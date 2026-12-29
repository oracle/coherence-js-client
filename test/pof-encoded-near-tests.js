/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { BoolValue } = require('google-protobuf/google/protobuf/wrappers_pb')
const { event, PofFrame } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { fixture } = require('./near/fixture')
const { keyType, CompositeKey } = require('./pof/portable')
const { accountType } = require('./pof/account')

const nil = Buffer.from('1564', 'hex')
const unknown = Buffer.from('15939c010040', 'hex')
const account = Buffer.from('15929c0102004e0341646101422a024e0345555240', 'hex')
const key = () => new CompositeKey('west', 9007199254740993n)

describe('Encoded near-cache reads', () => {
  it('owns complete frames and charges the exact key and value widths', async () => {
    const { cache, single, bulk, change } = fixture(new PofContext())
    const raw = cache.encoded()
    const front = await raw.near({ maxBytes: 16 })
    const source = Buffer.from(unknown)
    const batch = front.getAll(['a', 'b', 'a', 'missing'])
    assert.deepEqual(bulk[0].keys, ['a', 'b', 'missing'])
    bulk[0].raw('a', source)
    bulk[0].raw('b', nil)
    bulk[0].end()
    const rows = await batch
    assert.equal(rows.size, 2)
    source.fill(0)
    rows.get('a').toBuffer().fill(0)
    assert.deepEqual((await front.get('a')).toBuffer(), unknown)
    const fallback = new PofFrame(unknown)
    assert.deepEqual((await front.getOrDefault('b', fallback)).toBuffer(), nil)
    for (const expected of [null, fallback]) {
      const read = front.getOrDefault('missing', expected)
      single.at(-1).missing()
      assert.equal(await read, expected)
    }
    assert.equal(front.stats.residentBytes, 16)
    assert.equal(front.stats.hits, 2)
    assert.equal(front.stats.misses, 5)
    const large = front.get('c')
    single.at(-1).raw(account)
    assert.deepEqual((await large).toBuffer(), account)
    assert.equal(front.stats.residentEntries, 2)
    assert.equal(front.stats.residentBytes, 16)
    change('a')
    assert.equal(front.stats.residentBytes, 6)
    assert.equal(front.stats.invalidations, 1)
    await front.close()
  })

  it('keeps typed and encoded reads independent and uses typed key identity', async () => {
    const context = new PofContext([keyType, { ...accountType, create () { throw new Error('typed decoder') } }])
    const { cache, bulk, single, listeners } = fixture(context)
    const typed = await cache.near()
    const raw = cache.encoded()
    const front = await raw.near()
    const batch = front.getAll([key(), key(), 1, 1n])
    assert.deepEqual(bulk[0].keys, [key(), 1, 1n])
    bulk[0].raw(key(), account)
    bulk[0].raw(1, nil)
    bulk[0].raw(1n, unknown)
    bulk[0].end()
    assert.deepEqual((await batch).get(key()).toBuffer(), account)
    assert.deepEqual((await front.get(key())).toBuffer(), account)
    await assert.rejects(front.get(new PofFrame(nil)), /Unregistered/)
    const normal = typed.get(key())
    single[0].raw(account)
    await assert.rejects(normal, /typed decoder/)
    const remote = raw.get(1)
    single[1].raw(unknown)
    assert.deepEqual((await remote).toBuffer(), unknown)
    assert.deepEqual((await front.get(1)).toBuffer(), nil)
    assert.deepEqual((await front.get(1n)).toBuffer(), unknown)
    assert.equal(front.stats.hits, 3)
    assert.equal(typed.stats.residentEntries, 0)
    await front.close()
    assert.equal(listeners.size, 1)
    await typed.close()
  })

  it('rejects malformed and partial replies without warming any rows', async () => {
    const { cache, single, bulk } = fixture(new PofContext())
    const front = await cache.encoded().near()
    const invalid = front.get('a')
    single[0].raw(Buffer.alloc(0))
    await assert.rejects(invalid, /Truncated/)
    for (const [i, error] of [/Truncated/, /interrupted/].entries()) {
      const batch = front.getAll(['a', 'b'])
      bulk[i].raw('a', unknown)
      if (i === 0) bulk[i].raw('b', Buffer.of(21))
      else bulk[i].stream.emit('error', new Error('interrupted'))
      bulk[i].end()
      await assert.rejects(batch, error)
      assert.equal(front.stats.residentEntries, 0)
    }
    assert.ok(bulk[0].stream.cancelled)
    await front.close()
  })

  it('fences stale responses after changes, listener reset, truncate and close', async () => {
    const { cache, single, bulk, signal, change } = fixture(new PofContext())
    const front = await cache.encoded().near()
    const old = front.get('a')
    const joined = front.get('a')
    change('a')
    const newer = front.get('a')
    single[1].raw(nil)
    await newer
    single[0].raw(unknown)
    for (const result of await Promise.all([old, joined])) assert.deepEqual(result.toBuffer(), unknown)
    assert.deepEqual((await front.get('a')).toBuffer(), nil)

    const batch = front.getAll([1, 1n])
    bulk[0].raw(1, unknown)
    change(1, 'delete')
    bulk[0].raw(1n, nil)
    bulk[0].end()
    assert.equal((await batch).size, 2)
    assert.equal(front.stats.residentEntries, 2)
    assert.deepEqual((await front.get(1n)).toBuffer(), nil)
    const pending = front.get(1)
    signal(event.ListenerLifecycleEvent.RESET)
    const unprotected = front.get(1)
    signal(event.ListenerLifecycleEvent.READY)
    single[2].raw(nil)
    single[3].raw(unknown)
    await Promise.all([pending, unprotected])
    assert.equal(front.stats.bypasses, 1)
    assert.equal(front.stats.residentEntries, 0)
    const retired = front.get(1)
    cache.internalEmitter.emit(event.MapLifecycleEvent.TRUNCATED)
    single[4].raw(unknown)
    await retired
    assert.equal(front.stats.residentEntries, 0)
    const final = front.get(1)
    const rejected = assert.rejects(final, /closed/)
    await front.close()
    single[5].raw(unknown)
    await rejected
    await assert.rejects(front.get('a'), /closed/)
    assert.equal(front.stats.residentBytes, 0)
  })

  it('blocks admission during typed and encoded writes, including errors', async () => {
    const { cache, single } = fixture(new PofContext())
    const raw = cache.encoded()
    const front = await raw.near()
    const fill = async () => {
      const read = front.get('a')
      single.at(-1).raw(unknown)
      await read
    }
    await fill()
    for (const write of [() => cache.set('a', 2), () => raw.set('a', new PofFrame(nil))]) {
      const reply = Promise.withResolvers()
      cache.client.put = (req, meta, opts, cb) => reply.resolve(cb)
      const done = write()
      const complete = await reply.promise
      assert.equal(front.stats.residentEntries, 0)
      await fill()
      complete(new Error('deadline'))
      await assert.rejects(done, /deadline/)
      assert.equal(front.stats.residentEntries, 0)
      await fill()
    }
    assert.equal(front.stats.invalidations, 2)
    assert.equal(front.stats.bypasses, 2)
    await front.close()
  })

  it('always sends hasEntry to the server without consulting a warm front', async () => {
    const { cache, single, bytes } = fixture(new PofContext())
    const front = await cache.encoded().near()
    const warm = front.get(1n)
    single[0].raw(nil)
    await warm
    const calls = []
    cache.client.containsEntry = (request, metadata, options, callback) => {
      calls.push(request)
      if (calls.length === 1) callback(null, new BoolValue().setValue(false))
      else callback(new Error('server failed'))
    }
    assert.equal(await cache.hasEntry(1n, null), false)
    await assert.rejects(cache.hasEntry(1n, false), /server failed/)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0].getKey_asU8(), bytes(1n))
    assert.deepEqual(calls[0].getValue_asU8(), nil)
    assert.deepEqual(calls[1].getValue_asU8(), bytes(false))
    assert.equal(front.stats.hits, 0)
    assert.equal(front.stats.misses, 1)
    await front.close()
  })
})
