/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { Filters: F, Processors: P, PriorityProcessor, JsonIntegerKey, util } = require('../lib')
const { fixture } = require('./near/fixture')
const codec = new util.JSONSerializer()
const requests = new util.RequestFactory('targets', '', codec)
const encode = p => Buffer.from(requests.invoke('one', p).getProcessor_asU8())
const value = { '@version': 1, score: 7 }
const error = /JSON (wire key|bulk target|numeric key|key)|Missing key|round-trip/
for (const [type, create] of [
  ['ConditionalPutAll', map => P.conditionalPutAll(F.always(), map)],
  ['VersionedPutAll', map => P.versionedPutAll(map, true, true)]
]) describe('final JSON targets for ' + type, () => {
  function altered (id) {
    const later = { id: 2 }
    return create(new Map([[{ id: 1 }, { toJSON () { later.id = id; return value } }], [later, value]]))
  }

  it('rejects collisions and unique substitutions during value encoding, even inside wrappers', () => {
    for (const id of [1, 3]) {
      assert.throws(() => encode(altered(id)), error)
      assert.throws(() => encode(new PriorityProcessor(P.nop().andThen(altered(id).when(F.always())))), error)
    }
    const key = { id: 2 }
    const early = P.conditionalPut(F.always(), { toJSON () { key.id = 3; return 42 } })
    assert.throws(() => encode(early.andThen(create(new Map([[key, value]])))), error)
  })

  it('captures all siblings when an application encoder introduces a composite', () => {
    let calls = 0
    const wrapped = { toJSON () {
      calls++
      const key = { id: 2 }
      const early = P.conditionalPut(F.always(), { toJSON () { key.id = 3; return 42 } })
      return early.andThen(create(new Map([[key, value]])))
    } }
    assert.throws(() => encode(wrapped), error)
    assert.equal(calls, 1)
  })

  it('rejects a rewritten map, missing keys, changes in order and lost integer precision', () => {
    for (const keys of [[], ['one'], ['one', 'one'], ['one', 'third'], ['two', 'one'], ['one', null],
      ['one', undefined], ['one', Number.MAX_SAFE_INTEGER + 1]]) {
      const p = create(new Map([['one', value], ['two', value]]))
      p.entries.toJSON = () => ({ entries: keys.map(key => ({ key, value })) })
      assert.throws(() => encode(p), error)
    }
    const p = create(new Map([[new JsonIntegerKey(9007199254740993n), value]]))
    p.entries.toJSON = () => ({ entries: [{ key: new JsonIntegerKey(9007199254740992n), value }] })
    assert.throws(() => encode(p), error)
  })

  it('validates final aliases without interpreting data as nested processors', () => {
    const alias = keys => ({ toJSON: () => ({ '@class': 'util.processor.' + type, filter: F.always(),
      entries: { entries: keys.map(key => ({ key, value })) } }) })
    for (const keys of [[1, 1], [undefined], [null], [{ id: 1, tenant: undefined }], [-0]]) {
      assert.throws(() => encode(P.nop().andThen(alias(keys))), error)
    }
    assert.doesNotThrow(() => encode(alias([1, 1n, true, '1'])))
    const shared = create(new Map([['one', value]]))
    assert.doesNotThrow(() => encode(P.nop().andThen(shared).andThen({ toJSON: () => shared })))
    const data = { '@class': 'processor.' + type, value: null }
    for (const p of [P.conditionalPut(F.always(), data), { '@class': 'example.Custom', processor: data },
      create(new Map([['one', data]]))]) assert.deepEqual(encode(p), codec.serialize(p))
  })

  it('keeps raw integer tokens, field order, independent siblings and single value encoding', () => {
    let calls = 0
    const keys = [1, 1n, true, '1', new JsonIntegerKey(9007199254740993n), new JsonIntegerKey(9007199254740992n),
      { x: 1, y: 2 }, { y: 2, x: 1 }]
    const p = create(new Map(keys.map(key => [key, { toJSON () { calls++; return value } }])))
    const bytes = encode(p.andThen(create(new Map([['1', value]]))))
    assert.equal(calls, keys.length)
    assert.ok(bytes.includes('9007199254740993'))
    assert.deepEqual(encode(create(new Map())), codec.serialize(create(new Map())))
  })

  it('rejects before readiness and near invalidation for every selection', async () => {
    const { cache, single } = fixture()
    const near = await cache.near()
    try {
      const read = near.get('one')
      single[0].found(7)
      await read
      const before = near.stats.invalidations
      cache.client.waitForReady = cache.client.invoke = cache.client.invokeAll = assert.fail
      await assert.rejects(cache.invoke('one', altered(1)), error)
      for (const selector of [[], ['one'], F.always()]) await assert.rejects(cache.invokeAll(selector, altered(3)), error)
      assert.equal(await near.get('one'), 7)
      assert.equal(single.length, 1)
      assert.equal(near.stats.invalidations, before)
    } finally { await near.close() }
  })
})

describe('direct JSON write targets', () => {
  it('captures each key before a value can redirect, remove or append a later write', () => {
    for (const next of [1, 3]) {
      const later = { id: 2 }
      let calls = 0
      const first = { toJSON () {
        calls++
        later.id = next
        entries.delete('last')
        entries.set('new', 12)
        return false
      } }
      const entries = new Map([['first', first], [later, 7], ['last', null]])
      const rows = requests.putAll(entries).getEntryList()
      assert.deepEqual(rows.map(row => [codec.deserialize(row.getKey_asU8()), codec.deserialize(row.getValue_asU8())]),
        [['first', false], [{ id: 2 }, 7], ['last', null]])
      assert.equal(calls, 1)
    }
  })

  it('rejects original duplicate targets before any value encoding, readiness or near invalidation', async () => {
    const { cache, single } = fixture()
    const near = await cache.near()
    try {
      const read = near.get('one')
      single[0].found(7)
      await read
      const before = near.stats.invalidations
      cache.client.waitForReady = cache.client.putAll = assert.fail
      const later = { id: 1 }
      const first = { toJSON () { later.id = 3; return 42 } }
      await assert.rejects(cache.setAll(new Map([['one', first], [{ id: 1 }, 7], [later, 5]])), /Duplicate JSON wire key/)
      assert.equal(later.id, 1)
      assert.equal(await near.get('one'), 7)
      assert.equal(near.stats.invalidations, before)
    } finally { await near.close() }
  })
})
