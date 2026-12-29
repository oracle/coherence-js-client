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
const { BytesValue } = require('google-protobuf/google/protobuf/wrappers_pb')
const { Filters, InverseComparator, util } = require('../lib')
const { NamedCacheClient } = require('../lib/named-cache-client')
const { Entry } = require('../lib/grpc/messages_pb')
const { PofContext } = require('../lib/pof-context')

function enqueue (call, ...rows) {
  for (const row of rows) call.push(row)
}

function stub (serializer = new util.JSONSerializer(), read = () => {}) {
  const call = new Readable({ objectMode: true, highWaterMark: 3, read })
  const requests = []
  let cancellations = 0
  call.cancel = () => {
    cancellations++
    setImmediate(() => call.emit('error', new Error('cancelled')))
  }
  const open = name => (request, options) => {
    requests.push({ name, request, options })
    return call
  }
  const cache = Object.assign(Object.create(NamedCacheClient.prototype), {
    serializer,
    session: { options: { readyTimeoutInMillis: 30000 }, callOptions: () => ({}) },
    requestFactory: new util.RequestFactory('orders', 'scope', serializer),
    client: {
      waitForReady: (_, ready) => ready(),
      entrySet: open('entrySet'), keySet: open('keySet'), values: open('values')
    }
  })
  const entry = (key, value) => new Entry().setKey(serializer.serialize(key)).setValue(serializer.serialize(value))
  const bytes = value => new BytesValue().setValue(serializer.serialize(value))
  return { cache, call, requests, entry, bytes, cancellations: () => cancellations }
}

describe('Streaming queries', () => {
  for (const serializer of [new util.JSONSerializer(), new PofContext()]) {
    it('preserves ' + serializer.format + ' rows, duplicates and request fields', async () => {
      const filter = Filters.always()
      const comparator = new InverseComparator()
      const values = [0, 0, false, null, null, '', 'x', 'x']
      const keys = [0, false, '', 'd', 'e', 'f', 'g', 'h']
      const entries = keys.map((key, i) => ({ key, value: values[i] }))
      for (const [method, rpc, expected] of [
        ['streamEntries', 'entrySet', entries], ['streamValues', 'values', values], ['streamKeys', 'keySet', keys]
      ]) {
        const { cache, call, requests, entry, bytes, cancellations } = stub(serializer)
        const options = method === 'streamKeys' ? {} : { comparator }
        const rows = cache[method](filter, options)
        assert.equal(requests.length, 0)
        for (const item of expected) call.push(rpc === 'entrySet' ? entry(item.key, item.value) : bytes(item))
        call.push(null)
        assert.deepEqual(await Array.fromAsync(rows), expected)
        assert.equal(cancellations(), 0)
        assert.equal(requests.length, 1)
        const [{ name, request }] = requests
        assert.equal(name, rpc)
        assert.equal(request.getFormat(), serializer.format)
        assert.equal(request.getCache(), 'orders')
        assert.equal(request.getScope(), 'scope')
        const wire = cache.requestFactory[rpc](filter, options.comparator)
        assert.deepEqual(request.serializeBinary(), wire.serializeBinary())
        assert.ok(request.getFilter_asU8().length)
        if (options.comparator) assert.ok(request.getComparator_asU8().length)
      }
    })
  }

  for (const method of ['streamKeys', 'streamEntries', 'streamValues']) {
    it(method + ' drops repeated association callbacks by wire key and preserves the terminal error', async () => {
      const { cache, call, requests, bytes, entry } = stub(new PofContext())
      const result = cache[method](Filters.always().associatedWith('anchor'))
      assert.equal(requests.length, 0)
      const expected = k => {
        if (method === 'streamKeys') return k
        return method === 'streamValues' ? false : { key: k, value: false }
      }
      const row = key => method === 'streamKeys' ? bytes(key) : entry(key, false)
      enqueue(call, row(1), row(1), row(1n), row(1))
      assert.deepEqual(await result.next(), { value: expected(1), done: false })
      assert.equal(requests[0].name, method === 'streamKeys' ? 'keySet' : 'entrySet')
      const failure = new Error('terminal error after a partial partition')
      call.push(null)
      call.emit('error', failure)
      assert.deepEqual(await result.next(), { value: expected(1n), done: false })
      await assert.rejects(result.next(), e => e === failure)
    })
  }

  it('forwards association ordering and cancels the entry RPC when a values consumer stops', async () => {
    const { cache, call, requests, entry, cancellations } = stub()
    const query = Filters.always().associatedWith(0)
    const comparator = new InverseComparator()
    const result = cache.streamValues(query, { comparator })
    enqueue(call, entry('a', 0), entry('a', 0), entry('b', 0))
    assert.deepEqual(await result.next(), { value: 0, done: false })
    assert.deepEqual(requests[0].request.serializeBinary(), cache.requestFactory.entrySet(query, comparator).serializeBinary())
    await result.return()
    assert.equal(cancellations(), 1)
  })

  it('rejects ordering a key set or using unsupported POF controls before dispatch', async () => {
    const { cache, requests } = stub(new PofContext())
    assert.throws(() => cache.streamKeys(undefined, { comparator: new InverseComparator() }), /comparator/)
    const options = { comparator: { '@class': 'comparator.Unknown' } }
    await assert.rejects(cache.streamEntries(undefined, options).next(), /Unsupported POF comparator/)
    assert.equal(requests.length, 0)
  })

  it('explicit close ends pending ordinary queries without waiting for data', async () => {
    for (const method of ['streamEntries', 'streamKeys', 'streamValues']) {
      for (const filter of [Filters.always(), Filters.always().associatedWith('a')]) {
        const { cache, call, cancellations } = stub()
        const rows = cache[method](filter)
        const first = rows.next()
        await tick()
        await rows.return()
        assert.equal((await first).done, true)
        await rows.close()
        assert.equal((await rows.next()).done, true)
        await tick()
        assert.equal(cancellations(), 1)
        assert.equal(call.listenerCount('error'), 0)
      }
    }
  })

  it('bounds read-ahead and cancels exactly once on early return', async () => {
    let produced = 0
    const { cache, call, cancellations, bytes } = stub(undefined, function () {
      this.push(bytes(produced++))
    })
    let seen = 0
    for await (const value of cache.streamValues()) {
      assert.equal(value, seen++)
      await tick()
      assert.ok(produced <= seen + call.readableHighWaterMark)
      if (seen === 2) break
    }
    assert.equal(seen, 2)
    await tick()
    assert.equal(cancellations(), 1)
    assert.equal(call.readableLength, 0)
    assert.equal(call.listenerCount('error'), 0)
  })

  for (const method of ['streamKeys', 'streamValues', 'streamEntries']) {
    it(method + ' drains received rows then rejects the original gRPC error', async () => {
      const { cache, call, cancellations, entry, bytes } = stub()
      const rows = cache[method]()
      const encode = n => method === 'streamEntries' ? entry(n, n) : bytes(n)
      call.push(encode(1))
      assert.equal((await rows.next()).done, false)
      const error = Object.assign(new Error('partial result'), { code: 13 })
      // grpc-js delivers the final error just after push(null).
      enqueue(call, encode(2), encode(3), null)
      call.emit('error', error)
      await tick()
      for (const n of [2, 3]) {
        const expected = method === 'streamEntries' ? { key: n, value: n } : n
        assert.deepEqual(await rows.next(), { value: expected, done: false })
      }
      await assert.rejects(rows.next(), e => e === error)
      assert.equal((await rows.next()).done, true)
      assert.equal(cancellations(), 0)
      assert.equal(call.listenerCount('error'), 0)
    })
  }

  it('rejects interruption before the first row or a premature close', async () => {
    for (const terminal of ['error', 'close']) {
      const { cache, call } = stub()
      const first = cache.streamKeys().next()
      await tick()
      if (terminal === 'error') call.emit('error', new Error('unavailable'))
      else call.destroy()
      await assert.rejects(first, terminal === 'error' ? /unavailable/ : /closed before completion/)
    }
  })

  it('propagates an error raised during a synchronous transport read', async () => {
    const error = new Error('socket closed')
    const { cache, cancellations } = stub(undefined, function () { this.destroy(error) })
    await assert.rejects(cache.streamEntries().next(), e => e === error)
    await tick()
    assert.equal(cancellations(), 0)
  })

  it('fails on a malformed response and discards later rows', async () => {
    for (const method of ['streamEntries', 'streamKeys', 'streamValues']) {
      const { cache, call, cancellations, entry, bytes } = stub()
      const rows = cache[method]()
      const bad = Buffer.from([21, 123])
      const malformed = method === 'streamEntries' ? entry('a', 1).setValue(bad) : new BytesValue().setValue(bad)
      enqueue(call, malformed, bytes('discard'))
      await assert.rejects(rows.next(), SyntaxError)
      assert.equal(cancellations(), 1)
      assert.equal(call.readableLength, 0)
      assert.equal((await rows.next()).done, true)
    }
    const { cache, call } = stub()
    call.push(new BytesValue())
    await assert.rejects(cache.streamKeys().next(), /Missing key/)
  })

  it('keeps the same request deadline across readiness and dispatch', async () => {
    const { cache, call, requests } = stub()
    const deadline = new Date(Date.now() + 5000)
    let count = 0
    cache.session.callOptions = () => { count++; return { deadline } }
    cache.client.waitForReady = (by, cb) => {
      assert.equal(by, deadline.getTime())
      cb()
    }
    call.push(null)
    assert.deepEqual(await Array.fromAsync(cache.streamEntries()), [])
    assert.equal(count, 1)
    assert.equal(requests[0].options.deadline, deadline)
  })

  it('aborts while waiting for readiness, blocked reading or paused on a value', async () => {
    for (const stage of ['ready', 'reading', 'paused']) {
      const controller = new AbortController()
      const signal = controller.signal
      const { cache, call, requests, cancellations, bytes } = stub()
      let ready
      if (stage === 'ready') cache.client.waitForReady = (_, cb) => { ready = cb }
      const rows = cache.streamValues(undefined, { signal })
      const first = rows.next()
      if (stage === 'paused') {
        enqueue(call, bytes(0), bytes(false))
        assert.equal((await first).value, 0)
      }
      await tick()
      const reason = new Error('stop reading')
      controller.abort(reason)
      if (ready) ready()
      await assert.rejects(stage === 'paused' ? rows.next() : first, e => e === reason)
      assert.equal(cancellations(), stage === 'ready' ? 0 : 1)
      assert.equal(requests.length, cancellations())
      assert.equal(call.readableLength, 0)
      assert.equal(getEventListeners(signal, 'abort').length, 0)
    }
  })
})
