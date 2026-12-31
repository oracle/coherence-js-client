/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { describe, it } = require('mocha')
const Decimal = require('decimal.js')
const { Aggregators, Filters, JsonIntegerKey, Processors, util } = require('../lib')
const { Entry } = require('../lib/grpc/messages_pb')
const { fixture } = require('./near/fixture')

const large = () => new JsonIntegerKey(9007199254740993n)
const key = () => ({ tenant: 'east', id: large(), tags: [true, 1n, null] })
const frame = text => Buffer.from('\x15' + text)
const extract = Processors.extract()

describe('JSON bulk keys', () => {
  it('uses the original key identity for map operations, including equal objects and hash collisions', async () => {
    const { cache, bulk } = fixture()
    const input = [key(), { id: large(), tenant: 'east', tags: key().tags }, 1, 1n, '1', true,
      'Aa', 'BB', large(), new Decimal('1.25'), { toString: 'data' }]
    const read = cache.getAll([...input, key(), large(), 'absent'].values())
    assert.equal(bulk[0].keys.length, input.length + 1)
    input.forEach((k, i) => bulk[0].data(k, i === 0 ? null : i))
    bulk[0].end()
    const rows = await read
    assert.equal(rows.size, input.length)
    assert.equal(rows.has('absent'), false)
    assert.equal(rows.get(key()), null)
    assert.equal(rows.get(new Decimal('1.25')), 9)
    for (const [i, k] of input.entries()) assert.equal(rows.get(k), i === 0 ? null : i)
    assert.deepEqual([...rows.keys()], input)
    input[0].tenant = 'west'
    assert.equal(rows.has(input[0]), false)
    assert.equal(rows.has(key()), true)
    assert.equal(rows.set(key(), 42), rows)
    assert.equal(rows.size, input.length)
    assert.equal(rows.get(key()), 42)
    assert.equal(rows.delete(key()), true)
    assert.equal(rows.has(key()), false)
    assert.equal(rows.get(input[1]), 1)
  })

  it('allows equivalent nested string escapes and spacing without changing tokens or order', async () => {
    const { cache, bulk, bytes } = fixture()
    const input = { a: '🥁', text: 'x " y', id: large() }
    const read = cache.getAll([input])
    const json = String.raw` { "\u0061" : "\ud83e\udd41", "text":"x \u0022 y", "id":9007199254740993 } `
    bulk[0].stream.emit('data', new Entry().setKey(frame(json)).setValue(bytes(1)))
    bulk[0].end()
    assert.equal((await read).get(input), 1)
  })

  it('rejects duplicate targets before mutation or invalidation and coalesces duplicate reads', async () => {
    const { cache, single, bulk } = fixture()
    const near = await cache.near()
    const warm = near.get(key())
    single[0].found(7)
    await warm
    let calls = 0
    cache.client.putAll = cache.client.invokeAll = () => { calls++; throw new Error('unexpected call') }
    for (const keys of [[key(), key()], [large(), large()], [{ a: [0] }, { a: [0] }]]) {
      await assert.rejects(cache.setAll(new Map([[keys[0], 0], [keys[1], 1]])), /Duplicate JSON/)
      await assert.rejects(cache.invokeAll(keys, extract), /Duplicate JSON/)
      assert.throws(() => cache.requestFactory.aggregate(keys, Aggregators.count()), /Duplicate JSON/)
      assert.throws(() => cache.requestFactory.keySet(Filters.always().forKeys(new Set(keys))), /Duplicate JSON/)
      const read = cache.getAll(keys)
      assert.equal(bulk.at(-1).keys.length, 1)
      bulk.at(-1).end()
      assert.equal((await read).size, 0)
    }
    assert.equal(calls, 0)
    assert.equal(await near.get(key()), 7)
    assert.equal(single.length, 1)
    await near.close()
  })

  it('rejects dropped fields and coercions without invoking getters, dispatching or changing JSON values', async () => {
    const { cache, single, bulk } = fixture()
    let called = false
    const hidden = Object.defineProperty({ id: 1 }, 'tenant', { value: 'east' })
    const invalid = [{ id: 1, tenant: undefined }, { id: 1, tenant: () => 1 }, hidden,
      new Decimal(Number.NaN), [0, , 2], { id: [Symbol('a')] }, { id: new Date(0) }, new Map(), Buffer.of(42),
      { '@class': 'math.BigInt', value: '1' }, { id: '\ud800' }, { '\udfff': 1 }, { id: -0 },
      { get id () { called = true; return 1 } }, { toJSON () { called = true; return 1 } }]
    const near = await cache.near()
    for (const k of invalid) {
      await assert.rejects(cache.getAll(['first', k]), TypeError)
      await assert.rejects(near.getAll(['first', k]), TypeError)
      assert.throws(() => cache.requestFactory.putAll(new Map([[k, 1]])), TypeError)
      assert.throws(() => cache.requestFactory.listenerTarget(k), TypeError)
      assert.throws(() => cache.requestFactory.invokeAll([k], extract), TypeError)
    }
    assert.equal(called, false)
    assert.equal(bulk.length + single.length, 0)
    assert.equal(cache.serializer.serialize(invalid[0]).toString('utf8', 1), '{"id":1}')
    await near.close()
  })

  it('validates embedded key sets and processor maps at serialization time', () => {
    const { cache } = fixture()
    const requests = cache.requestFactory
    const put = map => Processors.conditionalPutAll(Filters.always(), map)
    for (const keys of [[key(), key()], [key(), { id: 1, tenant: undefined }]]) {
      const entries = new Map(keys.map(k => [k, 'v']))
      const predicate = Filters.always().forKeys(new Set(keys))
      assert.throws(() => requests.keySet(predicate.and(Filters.present())), TypeError)
      for (const proc of [put(entries), Processors.versionedPutAll(entries), extract.andThen(put(entries))]) {
        assert.throws(() => requests.invokeAll(Filters.always(), proc), /JSON/)
      }
    }
    const valid = new Map([[1, false], [1n, 0]])
    const request = requests.invokeAll(valid.keys(), put(valid))
    const result = cache.serializer.deserialize(request.getProcessor_asU8())
    assert.deepEqual(result.entries.entries, [{ key: 1, value: false }, { key: 1n, value: 0 }])
  })

  it('rejects a registered JSON handler that drops a key field in either direction', async () => {
    class TenantKey {
      constructor (id, tenant) { this.id = id; this.tenant = tenant }
    }
    const { cache, bulk } = fixture()
    const type = 'test.TenantKey'
    util.JSONSerializer.addTypeHandler({
      type, handles: obj => obj instanceof TenantKey,
      replace: obj => ({ '@class': type, id: obj.id }),
      revive: obj => new TenantKey(obj.id, 'default')
    })
    try {
      await assert.rejects(cache.getAll([new TenantKey(1, 'east')]), /round-trip/)
      assert.equal(bulk.length, 0)
      const read = cache.getAll([new TenantKey(1, 'default')])
      bulk[0].stream.emit('data', new Entry().setKey(frame('{"@class":"test.TenantKey","id":1,"tenant":"east"}')))
      await assert.rejects(read, /round-trip/)
      assert.ok(bulk[0].stream.cancelled)
    } finally {
      util.JSONSerializer.typeHandlers.delete(type)
    }
  })

  it('captures the requested identities before waiting for a connection', async () => {
    const { cache, bulk } = fixture()
    let ready
    cache.client.waitForReady = (_, callback) => { ready = callback }
    const first = { tenant: 'east' }
    const read = cache.getAll([first])
    first.tenant = 'west'
    ready()
    assert.deepEqual(bulk[0].keys, [{ tenant: 'east' }])
    bulk[0].data({ tenant: 'east' }, 7)
    bulk[0].end()
    assert.equal((await read).get({ tenant: 'east' }), 7)
  })

  for (const mode of ['getAll', 'invokeAll', 'filtered', 'restricted', 'near']) {
    it('rejects ambiguous ' + mode + ' replies atomically and leaves the next read usable', async () => {
      const { cache, bytes } = fixture()
      const near = await cache.near()
      let stream
      cache.client.getAll = cache.client.invokeAll = () => {
        stream = new EventEmitter()
        stream.cancel = () => { stream.cancelled = true }
        return stream
      }
      const keys = ['ok', { id: 1, tenant: 'east' }, 1n]
      const read = () => {
        if (mode === 'getAll') return cache.getAll(keys)
        if (mode === 'near') return near.getAll(keys)
        if (mode === 'restricted') return cache.invokeAll(Filters.always().forKeys(new Set(keys)), extract)
        return cache.invokeAll(mode === 'filtered' ? Filters.always() : keys, extract)
      }
      const data = raw => stream.emit('data', new Entry().setKey(raw).setValue(bytes(42)))
      const invalid = [
        [String.raw`"\u006fk"`, /Duplicate/],
        ['{"id":0,"id":1,"tenant":"east"}', /round-trip/],
        ['{"@class":"math.BigInt","value":"1","tenant":"east"}', /round-trip/],
        ['{"id":1.0,"tenant":"east"}', /round-trip/],
        [String.raw`"\ud800"`, /surrogate/]
      ]
      if (mode !== 'filtered') invalid.push(['{"tenant":"east","id":1}', /Unexpected/], ['"1"', /Unexpected/])
      for (const [token, error] of invalid) {
        const pending = read()
        data(bytes('ok'))
        data(frame(token))
        stream.emit('end')
        await assert.rejects(pending, error)
        assert.ok(stream.cancelled)
        assert.equal(near.stats.residentEntries, 0)
      }
      const next = read()
      data(bytes(keys[1]))
      stream.emit('end')
      const rows = await next
      assert.equal(rows.size, 1)
      assert.equal(rows.get({ ...keys[1] }), 42)
      await near.close()
    })
  }
})
