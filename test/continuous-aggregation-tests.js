/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mock } = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')
const { beforeEach, afterEach, describe, it } = require('mocha')
const {
  Session, event, Filters, Extractors, Aggregators: A, aggregator, ContinuousAggregationUnsupportedError
} = require('../lib')
const protocol = require('../lib/v1/protocol')
const { pack, unpack } = protocol
const { RequestError, serviceFor } = require('../lib/v1/transport')
const fixtures = require('./pof/fixtures')
const controls = fixtures('Control', '5c47e24004e43becf5e939018888e98d4de5cf07ca5077c0f5da436244115be9')
const aggregation = fixtures('Aggregation', '18ee6426fb639e2e6d655b04ee82907fbf5991b4e2e76a1f4dce65d63831f357')
const ns = 'coherence.cache.v1.'
const bytes = value => pack('google.protobuf.BytesValue', { value })
const identity = Extractors.identity()
const predicate = () => Filters.greater(identity, 10)

class Stream extends EventEmitter {
  requests = []
  cancelled = 0
  writable = true

  write ({ id, init, message }) {
    if (init) this.init = init
    else this.requests.push({ id, ...unpack(ns + 'NamedCacheRequest', message) })
    return this.writable
  }

  cancel () { this.cancelled++ }

  negotiate (version = 2, id = '1') {
    this.emit('data', { id, response: 'init', init: { protocolVersion: version } })
  }

  answer (id, cacheId, message, type = 'Message') {
    this.emit('data', { id, response: 'message', message: pack(ns + 'NamedCacheResponse', { type, cacheId, message }) })
  }

  complete (id) { this.emit('data', { id, response: 'complete' }) }
  reject (id) { this.emit('data', { id, response: 'error', error: { message: 'member denied' } }) }

  async ensure (operation, format = 'json') {
    assert.deepEqual(this.init, {
      protocol: 'CacheService', protocolVersion: 2, supportedProtocolVersion: 1, format, scope: 'tenant'
    })
    this.negotiate()
    const [ensure] = this.requests
    assert.equal(ensure.type, 'EnsureCache')
    assert.equal(unpack(ns + 'EnsureCacheRequest', ensure.message).cache, 'scores')
    this.answer(ensure.id, 42)
    assert.equal(this.requests.length, 1)
    this.complete(ensure.id)
    await tick()
    const request = this.requests[1]
    assert.equal(request.type, 'ContinuousAggregation')
    assert.equal(request.cacheId, 42)
    const definition = unpack(ns + 'ContinuousAggregationRequest', request.message)
    assert.equal(definition.operation, operation)
    return { id: request.id, definition }
  }
}

describe('Continuous aggregation', () => {
  let session, cache, streams, open, listen
  const last = () => streams.at(-1)
  const count = () => cache.continuousAggregation(predicate(), A.count())

  beforeEach(() => {
    streams = []
    open = mock.method(protocol, 'openStream', () => {
      const stream = new Stream()
      streams.push(stream)
      return stream
    })
    listen = mock.method(event.MapEventsManager.prototype, 'open', () => {})
    session = new Session({ scope: 'tenant' })
    cache = session.getCache('scores')
  })

  afterEach(async () => {
    open.mock.restore()
    listen.mock.restore()
    await session.close()
    for (const stream of streams) assert.equal(stream.cancelled, 1)
  })

  it('validates definitions locally and freezes both controls before registration', async () => {
    class Custom extends aggregator.CountAggregator {}
    for (const agent of [null, new Custom(), A.record(), A.top(2), A.count().andThen(A.count())]) {
      assert.throws(() => cache.continuousAggregation(predicate(), agent), /Unsupported continuous/)
    }
    const rewritten = A.count()
    rewritten.toJSON = () => A.reduce(Extractors.identity())
    assert.throws(() => cache.continuousAggregation(predicate(), rewritten), /Unsupported continuous/)
    assert.throws(() => cache.continuousAggregation(Filters.event(predicate()), A.count()), /predicate/)
    const filter = predicate()
    const agent = A.max('balance')
    const definition = cache.continuousAggregation(filter, agent)
    const codec = cache.getSerializer()
    const expected = { filter: codec.serialize(filter), aggregator: codec.serialize(agent) }
    filter.value = 99
    agent.extractor.name = 'other'
    assert.equal(streams.length, 0)
    for (const operation of ['Register', 'Query', 'Remove']) {
      const done = definition[operation.toLowerCase()]()
      const stream = last()
      const call = await stream.ensure(operation)
      assert.deepEqual(call.definition, { operation, ...expected })
      if (operation === 'Query') stream.answer(call.id, undefined, bytes(codec.serialize(123)))
      stream.complete(call.id)
      assert.equal(await done, operation === 'Query' ? 123 : undefined)
      assert.equal(stream.cancelled, 1)
    }
    assert.equal(streams.length, 3)
  })

  it('uses the handle format and shared Java controls, retaining POF decimal results', async () => {
    const map = session.getMap('scores', 'pof')
    for (const name of ['count', 'min', 'max', 'sum', 'average', 'distinct']) {
      const agent = name === 'count' ? A.count() : A[name](identity)
      const def = map.continuousAggregation(predicate(), agent)
      const install = def.register()
      const stream = last()
      const { id, definition } = await stream.ensure('Register', 'pof')
      assert.deepEqual(definition.filter, controls.gt)
      assert.deepEqual(definition.aggregator, name === 'count' ? controls.count : aggregation[name])
      stream.complete(id)
      await install
    }
    const query = map.continuousAggregation(predicate(), A.sum(identity)).query()
    const stream = last()
    const { id } = await stream.ensure('Query', 'pof')
    stream.answer(id, 42, bytes(aggregation.sumResult))
    stream.complete(id)
    assert.ok((await query).eq('12.50'))
  })

  it('rejects downgrade or malformed negotiation before ensure, leaving the v1 cache stream alone', async () => {
    const service = serviceFor(session, 'CacheService')
    const ensure = service.request('EnsureCache', undefined, pack(ns + 'EnsureCacheRequest', { cache: 'scores' }))
    const sibling = last()
    assert.equal(sibling.init.protocolVersion, 1)
    sibling.negotiate(1)
    for (const [version, id, error] of [[1, '1', ContinuousAggregationUnsupportedError], [3, '1', /Init/], [2, '7', /Init/]]) {
      const request = count().register()
      const stream = last()
      stream.negotiate(version, id)
      await assert.rejects(request, error)
      assert.equal(stream.requests.length, 0)
    }
    sibling.answer('2', 7)
    sibling.complete('2')
    assert.equal((await ensure).target, 7)
    assert.equal(service.closed, false)
    assert.ok(cache.active)
  })

  it('requires a positive ensured ID without payload on each new stream', async () => {
    for (const [target, message] of [[undefined], [0], [-1], [2, bytes(Buffer.alloc(0))]]) {
      const request = count().register()
      const stream = last()
      stream.negotiate()
      if (target !== undefined) stream.answer('2', target, message)
      stream.complete('2')
      await assert.rejects(request, /cache ID/)
      assert.equal(stream.requests.length, 1)
    }
  })

  it('requires ack-only registration and removal, independent of unsolicited lifecycle events', async () => {
    for (const operation of ['Register', 'Remove']) {
      const request = count()[operation.toLowerCase()]()
      const stream = last()
      const { id } = await stream.ensure(operation)
      stream.answer('0', 42, undefined, 'Destroyed')
      stream.answer(id, 42)
      stream.complete(id)
      await assert.rejects(request, /Unexpected continuous/)
      assert.ok(cache.active)
    }
    const registration = count().register()
    const stream = last()
    const { id } = await stream.ensure('Register')
    stream.answer('0', 42, undefined, 'Destroyed')
    stream.complete('999')
    stream.reject(id)
    await assert.rejects(registration, e => e instanceof RequestError && e.message === 'member denied')
    assert.equal(streams.length, 3)
    assert.ok(cache.active)
  })

  it('requires one query payload and matching Complete, including an error after data', async () => {
    const data = bytes(cache.getSerializer().serialize(5))
    const cases = [
      [() => {}, /BytesValue/],
      [(s, id) => s.answer(id, 42, pack('google.protobuf.Int32Value', { value: 5 })), /BytesValue/],
      [(s, id) => s.answer(id, 43, data), /proxy ID/],
      [(s, id) => { s.answer(id, 42, data); s.answer(id, 42, data) }, /Multiple/],
      [(s, id) => { s.answer(id, 42, data); s.reject(id) }, /member denied/]
    ]
    for (const [respond, reason] of cases) {
      const query = count().query()
      const stream = last()
      const { id } = await stream.ensure('Query')
      respond(stream, id)
      stream.complete(id)
      await assert.rejects(query, reason)
    }
  })

  it('never sends an expired or cancelled operation, including one waiting on drain', async () => {
    const def = count()
    await assert.rejects(def.remove({ deadline: new Date(0) }), /deadline/)
    await assert.rejects(def.register({ signal: AbortSignal.abort() }), { name: 'AbortError' })
    assert.equal(streams.length, 0)
    const control = new AbortController()
    const removal = def.remove({ signal: control.signal })
    const stream = last()
    stream.writable = false
    stream.negotiate()
    stream.answer('2', 42)
    stream.complete('2')
    await tick()
    control.abort()
    stream.emit('drain')
    await assert.rejects(removal, { name: 'AbortError' })
    assert.equal(stream.requests.length, 1)
  })

  it('uses one deadline through ensure and completion and ignores late data', async () => {
    const clock = mock.method(Date, 'now', () => 1000)
    try {
      const register = count().register({ deadline: 1100 })
      const first = last()
      first.negotiate()
      first.answer('2', 42)
      first.complete('2')
      clock.mock.mockImplementation(() => 1100)
      await assert.rejects(register, /deadline/)
      assert.equal(first.requests.length, 1)
      const query = count().query({ deadline: 1200 })
      const second = last()
      const { id } = await second.ensure('Query')
      second.answer(id, 42, bytes(cache.getSerializer().serialize(3)))
      clock.mock.mockImplementation(() => 1200)
      second.complete(id)
      await assert.rejects(query, /deadline/)
    } finally {
      clock.mock.restore()
    }
  })

  it('does not retry uncertain writes, cancel siblings or implicitly remove on release', async () => {
    const def = count()
    const controller = new AbortController()
    const request = def.register({ signal: controller.signal })
    const first = last()
    const secondRequest = def.query()
    const second = last()
    const install = await first.ensure('Register')
    const read = await second.ensure('Query')
    controller.abort()
    first.complete(install.id)
    await assert.rejects(request, { name: 'AbortError' })
    second.answer(read.id, 42, bytes(cache.getSerializer().serialize(7)))
    second.complete(read.id)
    assert.equal(await secondRequest, 7)
    const remove = def.remove()
    await last().ensure('Remove')
    last().emit('end')
    await assert.rejects(remove, /ended/)
    const pending = def.query()
    const stopped = assert.rejects(pending, /released/)
    await cache.release()
    await stopped
    assert.throws(count, /inactive/)
    await assert.rejects(def.register(), /released/)
    assert.equal(streams.length, 4)
  })

  it('closes an outstanding operation with the session', async () => {
    const pending = count().register()
    const stopped = assert.rejects(pending, /closed/)
    await session.close()
    await stopped
    assert.equal(last().requests.length, 0)
  })
})
