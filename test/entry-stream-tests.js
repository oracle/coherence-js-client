/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { getEventListeners } = require('node:events')
const { Readable } = require('node:stream')
const { setImmediate: tick } = require('node:timers/promises')
const { describe, it } = require('mocha')
const { Filters, util } = require('../lib')
const { NamedCacheClient } = require('../lib/named-cache-client')
const { KeySpace } = require('../lib/key-identity')
const { Entry } = require('../lib/grpc/messages_pb')

describe('Internal filtered entry stream', () => {
  const serializer = new util.JSONSerializer()
  const row = (key, value) => new Entry().setKey(serializer.serialize(key)).setValue(serializer.serialize(value))

  function enqueue (call, ...rows) {
    for (const entry of rows) call.push(entry)
  }

  function setup (read = () => {}) {
    const call = new Readable({ objectMode: true, highWaterMark: 3, read })
    const requests = []
    let cancellations = 0
    call.cancel = () => {
      cancellations++
      // grpc-js can signal a cancellation after iteration has already stopped.
      setImmediate(() => call.emit('error', new Error('cancelled')))
    }
    const cache = Object.assign(Object.create(NamedCacheClient.prototype), {
      serializer,
      keySpace: new KeySpace(serializer),
      session: { options: {}, callOptions: () => ({}) },
      requestFactory: new util.RequestFactory('snapshot', 'scope', serializer),
      client: {
        waitForReady: (_, ready) => ready(),
        entrySet (request) {
          requests.push(request)
          return call
        }
      }
    })
    return { call, cache, requests, cancellations: () => cancellations }
  }

  it('pulls lazily, bounds prefetch for a slow reader and preserves order', async () => {
    let produced = 0
    const { cache, call, requests, cancellations } = setup(function () {
      this.push(produced < 100 ? row({ id: produced }, produced++) : null)
    })
    const filter = Object.freeze(Filters.greater('id', 1n))
    const { signal } = new AbortController()
    const rows = cache.streamViewEntries(filter, signal)
    assert.equal(requests.length, 0)
    let seen = 0
    for await (const { key, value, identity } of rows) {
      assert.deepEqual(key, { id: seen })
      assert.equal(value, seen)
      assert.equal(identity, cache.keySpace.fromKey({ id: seen++ }))
      if (seen === 1) {
        await tick()
        assert.ok(produced <= seen + call.readableHighWaterMark)
        assert.ok(call.readableLength <= call.readableHighWaterMark)
      }
    }
    assert.equal(seen, 100)
    assert.equal(cancellations(), 0)
    assert.equal(getEventListeners(signal, 'abort').length, 0)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].getCache(), 'snapshot')
    assert.equal(requests[0].getScope(), 'scope')
    assert.equal(requests[0].getFormat(), 'json')
    assert.deepEqual(requests[0].getFilter_asU8(), serializer.serialize(filter))
    assert.equal(filter.value, 1n)
  })

  it('cancels on break and drops prefetched entries', async () => {
    const { cache, call, cancellations } = setup()
    enqueue(call, row(false, 0), row(0, ''), row(1, 'unread'))
    const seen = []
    for await (const { key, value } of cache.streamViewEntries(Filters.always())) {
      seen.push([key, value])
      if (key === 0) break
    }
    assert.deepEqual(seen, [[false, 0], [0, '']])
    assert.equal(cancellations(), 1)
    assert.equal(call.destroyed, true)
    assert.equal(call.readableLength, 0)
    await tick()
    assert.equal(call.listenerCount('error'), 0)
  })

  it('aborts before or during readiness without sending a late request', async () => {
    const { cache, requests } = setup()
    const controller = new AbortController()
    let ready
    cache.client.waitForReady = (_, cb) => { ready = cb }
    const read = cache.streamViewEntries(Filters.always(), controller.signal).next()
    await tick()
    controller.abort()
    await assert.rejects(read, { name: 'AbortError' })
    ready()
    await assert.rejects(cache.streamViewEntries(Filters.always(), controller.signal).next(), { name: 'AbortError' })
    assert.equal(requests.length, 0)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })

  it('cleans up when readiness fails without starting a stream', async () => {
    const { cache, requests } = setup()
    const { signal } = new AbortController()
    const error = new Error('channel closed')
    cache.client.waitForReady = (_, ready) => ready(error)
    await assert.rejects(cache.streamViewEntries(Filters.always(), signal).next(), error)
    assert.equal(getEventListeners(signal, 'abort').length, 0)
    assert.equal(requests.length, 0)
  })

  for (const paused of [false, true]) {
    it('aborts while ' + (paused ? 'paused at a row' : 'waiting for data'), async () => {
      const { cache, call, cancellations } = setup()
      const controller = new AbortController()
      const rows = cache.streamViewEntries(Filters.always(), controller.signal)
      const first = rows.next()
      if (paused) {
        enqueue(call, row('', null), row(1, 2))
        assert.equal((await first).value.value, null)
      }
      await tick()
      const reason = new Error('resync')
      controller.abort(reason)
      assert.equal(cancellations(), 1)
      assert.equal(call.readableLength, 0)
      await assert.rejects(paused ? rows.next() : first, reason)
      assert.equal(cancellations(), 1)
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    })
  }

  it('propagates an interrupted RPC after a partial result', async () => {
    const { cache, call } = setup()
    const { signal } = new AbortController()
    const rows = cache.streamViewEntries(Filters.always(), signal)
    call.push(row(1, 2))
    assert.equal((await rows.next()).value.value, 2)
    const failure = new Error('stream interrupted')
    enqueue(call, row(2, 3), null)
    call.emit('error', failure)
    assert.equal(getEventListeners(signal, 'abort').length, 0)
    await assert.rejects(rows.next(), failure)
    assert.equal(call.readableLength, 0)
  })

  it('rejects and cancels on a missing, malformed or unstable key or a malformed value', async () => {
    const invalid = Buffer.from([21, 123])
    for (const [bad, expected] of [[new Entry(), /Missing key/], [row(1, 2).setKey(invalid), SyntaxError],
      [row(1, 2).setValue(invalid), SyntaxError], [row(1, 2).setKey(Buffer.from('\x151.0')), /round-trip/]]) {
      const { cache, call, cancellations } = setup()
      enqueue(call, bad, row('ignored', false))
      const rows = cache.streamViewEntries(Filters.always())
      await assert.rejects(rows.next(), expected)
      assert.equal(cancellations(), 1)
      assert.equal(call.readableLength, 0)
      assert.equal((await rows.next()).done, true)
    }
  })
})
