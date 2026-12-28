/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { Aggregators, event, Filters, Processors, util } = require('../lib')
const { Entry, MapEventResponse } = require('../lib/grpc/messages_pb')
const { KeySpace } = require('../lib/key-identity')
const { PofContext } = require('../lib/pof-context')
const { fixture } = require('./near/fixture')
const fixtures = require('./pof/fixtures')
const { CompositeKey, keyType, boxedKeyType } = require('./pof/portable')

const frames = fixtures('KeyIdentity', '015784ca6c36a8c14d99c155240dd6a758c7460c83ae6c073dcdad87826df6e2')
const primitive = new PofContext([keyType])
const boxed = new PofContext([boxedKeyType])
const key = id => new CompositeKey('west', id)
const queryResult = bytes => Buffer.concat([Buffer.from('15a80e0000', 'hex'), bytes.subarray(1), Buffer.from('026440', 'hex')])

describe('POF key identity', () => {
  it('matches all Java primitive and boxed keys including zero, null and a large Long', () => {
    const actual = {}
    for (const [name, context] of [['primitive', primitive], ['boxed', boxed]]) {
      const requests = new util.RequestFactory('keys', '', context)
      const space = new KeySpace(context)
      for (const id of [0n, 1n, 42n, 9007199254740993n, null]) {
        if (id === null && name === 'primitive') continue
        const bytes = requests.get(key(id)).getKey_asU8()
        actual[name + id] = bytes
        assert.deepEqual(context.deserializeResult(queryResult(bytes)).key, key(id))
        assert.equal(space.fromBytes(bytes), space.fromKey(key(id)))
      }
    }
    fixtures.checkFrames(frames, actual)
    assert.throws(() => primitive.serialize(key(null)), /Long/)
    assert.throws(() => primitive.deserializeResult(queryResult(frames.boxednull)), /Unexpected POF type/)
  })

  it('keeps boxed defaults explicit and allows nullable scalar fields', () => {
    class Data {}
    const types = ['String', 'Integer', 'Long', 'Boolean']
    const properties = types.map((type, index) => ({ index, name: type, type, boxed: true }))
    const context = new PofContext([{ typeId: 10003, version: 0, ctor: Data, properties }])
    const value = Object.assign(new Data(), { String: null, Integer: 0, Long: 1n, Boolean: false })
    const bytes = context.serialize(value)
    assert.equal(bytes.toString('hex'), '15939c01000064014100024201034a0040')
    assert.deepEqual(context.deserialize(bytes), value)
    assert.deepEqual(context.deserialize(Buffer.from('15939c010040', 'hex')),
      Object.assign(new Data(), { String: null, Integer: null, Long: null, Boolean: null }))
  })

  it('rejects reinterpreted keys in entries, events and similarity results without restricting values', () => {
    for (const id of [0n, 1n]) {
      const bytes = frames['boxed' + id]
      assert.deepEqual(primitive.deserialize(bytes), key(id))
      const entry = new util.NamedCacheEntry(bytes, bytes, primitive)
      const change = new event.MapEvent({}, new MapEventResponse().setKey(bytes), primitive)
      assert.deepEqual(entry.value, key(id))
      assert.throws(() => entry.key, /round-trip/)
      assert.throws(() => change.key, /round-trip/)
      assert.throws(() => primitive.deserializeResult(queryResult(bytes)), /round-trip/)
      assert.throws(() => boxed.deserializeResult(queryResult(frames['primitive' + id])), /round-trip/)
    }
    assert.deepEqual(primitive.deserializeResult(queryResult(frames.boxed42)).key, key(42n))
  })

  it('rejects lossy bindings even for embedded and encoded requests before dispatch', async () => {
    const badReaders = [
      { ...keyType, create: fields => key(fields.id + 1n) },
      { ...keyType, properties: [keyType.properties[0]] }
    ]
    for (const binding of badReaders) {
      const context = new PofContext([binding])
      const { cache, single, bulk } = fixture(context)
      const bad = key(1n)
      const map = new Map([[bad, 'one']])
      const requests = cache.requestFactory
      assert.doesNotThrow(() => context.serialize(bad))
      assert.throws(() => requests.put(bad, 'one'), /round-trip/)
      assert.throws(() => requests.listenerTarget(bad), /round-trip/)
      assert.throws(() => requests.keySet(Filters.always().forKeys(new Set([bad]))), /round-trip/)
      assert.throws(() => requests.invoke('x', Processors.conditionalPutAll(Filters.always(), map)), /round-trip/)
      await assert.rejects(cache.get(bad), /round-trip/)
      await assert.rejects(cache.encoded().getAll(['ok', bad]), /round-trip/)
      assert.equal(single.length + bulk.length, 0)
    }
  })

  it('rejects duplicate wire keys, invalid boxing and noncanonical NaN keys', () => {
    const keys = new Set([key(1n), key(1n)])
    const requests = new util.RequestFactory('keys', '', primitive)
    assert.throws(() => requests.keySet(Filters.always().forKeys(keys)), /Duplicate POF/)
    assert.throws(() => requests.getAll(keys), /Duplicate POF/)
    assert.throws(() => requests.invokeAll(keys, Processors.touch()), /Duplicate POF/)
    assert.throws(() => requests.aggregate(keys, Aggregators.count()), /Duplicate POF/)
    for (const field of [{ boxed: 1 }, { boxed: true, type: 10001 }]) {
      const properties = [{ ...keyType.properties[1], ...field }]
      assert.throws(() => new PofContext([{ ...keyType, properties }]), /property/)
    }
    const alternate = Buffer.from('15457ff8000000000001', 'hex')
    assert.ok(Number.isNaN(primitive.deserialize(alternate)))
    const space = new KeySpace(primitive)
    assert.throws(() => space.fromBytes(alternate), /NaN|round-trip/)
    assert.equal(space.fromBytes(primitive.serialize(NaN)), space.fromKey(NaN))
  })

  it('discards a partial bulk reply and purges both fronts on a mismatched event key', async () => {
    const { cache, single, bulk, change } = fixture(primitive)
    const front = await cache.near()
    const raw = await cache.encoded().near()
    for (const target of [cache, cache.encoded(), front, raw]) {
      const pending = target.getAll(['ok', key(1n)])
      const call = bulk.at(-1)
      call.data('ok', 'warm')
      call.stream.emit('data', new Entry().setKey(frames.boxed1).setValue(primitive.serialize('one')))
      call.end()
      await assert.rejects(pending, /round-trip/)
      assert.ok(call.stream.cancelled)
    }
    for (const target of [front, raw]) {
      assert.equal(target.stats.residentEntries, 0)
      const read = target.get('ok')
      single.at(-1).found('warm')
      await read
      assert.equal(target.stats.residentEntries, 1)
    }
    change(null, 'update', frames.boxed1)
    for (const target of [front, raw]) {
      assert.equal(target.stats.residentEntries, 0)
      await target.close()
    }
  })
})
