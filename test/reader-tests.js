/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { setImmediate: tick, setTimeout: delay } = require('node:timers/promises')
const { Readable } = require('node:stream')
const { Metadata } = require('@grpc/grpc-js')
const { Entry } = require('../lib/grpc/messages_pb')
const { fixture } = require('./near/fixture')

function watched () {
  const base = fixture()
  const watches = []
  base.cache.watchNearKey = (id, invalidate) => {
    const gate = Promise.withResolvers()
    const watch = { id, invalidate, closed: false, deny: gate.reject, ack: () => gate.resolve(async () => { watch.closed = true }) }
    watches.push(watch)
    return gate.promise
  }
  return { ...base, watches }
}

describe('Present-key near readers', () => {
  it('waits for the ACK, shares fills and fences events before admission', async () => {
    const { cache, watches, single } = watched()
    const near = await cache.near({ mode: 'present' })
    const a = near.get('k')
    const b = near.get('k')
    assert.equal(watches.length, 1)
    assert.equal(single.length, 0)
    watches[0].ack()
    await tick()
    watches[0].invalidate()
    single[0].found(1)
    assert.deepEqual(await Promise.all([a, b]), [1, 1])
    assert.ok(watches[0].closed)
    assert.equal(near.stats.residentEntries, 0)
    const c = near.get('k')
    watches[1].ack()
    await tick()
    single[1].found(2)
    assert.equal(await c, 2)
    watches[0].invalidate()
    assert.equal(await near.get('k'), 2)
    assert.equal(near.stats.hits, 1)
    await near.close()
    assert.ok(watches[1].closed)
  })

  it('closes before a delayed ACK and retires the late membership without a read', async () => {
    const { cache, watches, single } = watched()
    const near = await cache.near({ mode: 'present' })
    const pending = assert.rejects(near.get('k'), /closed/)
    await near.close()
    await pending
    watches[0].ack()
    await tick()
    assert.ok(watches[0].closed)
    assert.equal(single.length, 0)
  })

  it('drops rejected, missing, oversized, evicted and expired subscriptions', async () => {
    const { cache, watches, single } = watched()
    const near = await cache.near({ mode: 'auto', maxEntries: 1, maxBytes: 100, ttlMillis: 50 })
    const denied = near.get('denied')
    watches[0].deny(new Error('denied'))
    await assert.rejects(denied, /denied/)
    assert.equal(single.length, 0)
    for (const [i, value] of [undefined, 'x'.repeat(200), 3, 4].entries()) {
      const read = near.get(i)
      watches.at(-1).ack()
      await tick()
      if (value === undefined) single.at(-1).missing()
      else single.at(-1).found(value)
      assert.equal(await read, value ?? null)
    }
    assert.ok(watches.slice(1, 4).every(w => w.closed))
    await delay(75)
    assert.ok(watches[4].closed)
    await near.close()
  })
})

function bundle (size = 2, wait = 500) {
  const { cache, bytes } = fixture()
  const rpcs = []
  cache.client.getAll = (request, headers) => {
    const stream = new Readable({ objectMode: true, read () {} })
    const rpc = {
      keys: request.getKeyList().map(k => cache.serializer.deserialize(k)), headers, stream,
      data: (k, v) => stream.push(new Entry().setKey(bytes(k)).setValue(v)),
      end: () => stream.push(null)
    }
    stream.cancel = () => { rpc.cancelled = true }
    rpcs.push(rpc)
    return stream
  }
  const reader = cache.readBundler({ maxSize: size, delayMillis: wait })
  return { rpcs, reader, bytes, cache }
}

describe('Read bundling', () => {
  it('coalesces only open batches, deduplicates and decodes owned copies after clean EOF', async () => {
    const { reader, bytes, rpcs } = bundle()
    const first = Promise.all([reader.get('a'), reader.get('a')])
    const second = Promise.all([reader.get('a'), reader.get('b')])
    await tick()
    assert.deepEqual(rpcs.map(r => r.keys), [['a'], ['a', 'b']])
    rpcs[0].data('a', bytes({ score: 1 }))
    rpcs[1].data('b', bytes(null))
    rpcs[1].end()
    assert.deepEqual(await second, [undefined, null])
    rpcs[0].end()
    const [a, b] = await first
    a.score++
    assert.equal(b.score, 1)
    reader.close()
  })

  it('isolates caller cancellation and cancels the RPC when nobody is listening', async () => {
    const { reader, bytes, rpcs } = bundle()
    const c = new AbortController()
    const a = reader.get(1, { signal: c.signal })
    const b = reader.get(2)
    await tick()
    c.abort()
    await assert.rejects(a, /aborted/)
    assert.ok(!rpcs[0].cancelled)
    rpcs[0].data(1, bytes('discard'))
    rpcs[0].data(2, bytes('keep'))
    rpcs[0].end()
    assert.equal(await b, 'keep')
    const both = Promise.allSettled([reader.get(1), reader.get(2)])
    await tick()
    reader.close()
    assert.ok((await both).every(r => r.status === 'rejected'))
    assert.ok(rpcs[1].cancelled)
    await assert.rejects(reader.get(3), /closed/)
  })

  it('counts collection delay, drops pre-cancelled work and isolates caller headers', async () => {
    const { reader, rpcs, cache } = bundle()
    await assert.rejects(reader.get(1, { signal: AbortSignal.abort() }), /aborted/)
    await assert.rejects(reader.get(1, { deadline: Date.now() + 10 }), /deadline/)
    const headers = new Metadata()
    headers.set('x-reader', 'private')
    const shared = reader.get(1)
    const one = reader.get(2, { metadata: headers })
    headers.set('x-reader', 'mutated')
    await tick()
    assert.equal(rpcs.length, 1)
    assert.deepEqual(rpcs[0].keys, [2])
    assert.deepEqual(rpcs[0].headers.get('x-reader'), ['private'])
    rpcs[0].end()
    assert.equal(await one, undefined)
    cache.release()
    await assert.rejects(shared, /closed/)
  })

  it('isolates malformed values and rejects every caller on bad keys or transport failure', async () => {
    const { reader, rpcs, bytes } = bundle()
    for (const mode of ['value', 'foreign', 'duplicate', 'error']) {
      const results = Promise.allSettled([reader.get('a'), reader.get('b')])
      await tick()
      const rpc = rpcs.at(-1)
      rpc.data('a', bytes(0))
      if (mode === 'error') rpc.stream.destroy(new Error('lost'))
      else {
        rpc.data({ value: 'b', foreign: 'c', duplicate: 'a' }[mode], Buffer.of(21, 123))
        rpc.end()
      }
      const [a, b] = await results
      assert.equal(a.status, mode === 'value' ? 'fulfilled' : 'rejected')
      assert.equal(b.status, 'rejected')
    }
    reader.close()
  })
})
