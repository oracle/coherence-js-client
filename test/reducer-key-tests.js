/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { BytesValue } = require('google-protobuf/google/protobuf/wrappers_pb')
const { Aggregators: A, Extractors: E, Filters, JsonIntegerKey, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')
const { fixture } = require('./near/fixture')
const fixtures = require('./pof/fixtures')
const { CompositeKey, keyType, boxedKeyType } = require('./pof/portable')
const frames = fixtures('KeyIdentity', '015784ca6c36a8c14d99c155240dd6a758c7460c83ae6c073dcdad87826df6e2')
const reduce = () => A.reduce(E.identity())
const json = text => Buffer.from('\x15' + text)
const map = entries => '{"@class":"util.LiteMap","entries":[' + entries + ']}'
const row = (key, value = '42') => '{"key":' + key + ',"value":' + value + '}'

function harness (serializer = new util.JSONSerializer()) {
  const { cache } = fixture(serializer)
  let complete
  cache.client.aggregate = (_r, _metadata, _options, done) => { complete = done }
  const query = (bytes, agent = reduce(), keys) => {
    const result = keys === undefined ? cache.aggregate(agent) : cache.aggregate(keys, agent)
    complete(null, new BytesValue().setValue(bytes))
    return result
  }
  return { cache, query, finish: (bytes, error = null) => complete(error, new BytesValue().setValue(bytes)) }
}

describe('Reducer result key identity', () => {
  it('preserves raw JSON integer tokens, tags, ordered fields and nested escaped strings', async () => {
    const { query } = harness()
    const keys = ['9007199254740992', '9007199254740993', 'true', '1', '"1"',
      '{"@class":"math.BigInt","value":"1"}', '{"id":1}', '{"id":1,"tenant":"east"}',
      String.raw`{"text":"\ud83e\udd41","id":9007199254740993}`]
    const result = await query(json(map(keys.map(k => row(k)).join(','))))
    assert.equal(result.length, keys.length)
    assert.deepEqual(result.slice(0, 6).map(e => e.key),
      [new JsonIntegerKey(9007199254740992n), new JsonIntegerKey(9007199254740993n), true, 1, '1', 1n])
    assert.deepEqual(result.slice(6).map(e => e.key),
      [{ id: 1 }, { id: 1, tenant: 'east' }, { text: '🥁', id: new JsonIntegerKey(9007199254740993n) }])
  })

  it('rejects duplicate or lossy JSON keys atomically and leaves the next result usable', async () => {
    const { query } = harness()
    const cases = [
      [map(row('"one"') + ',' + row(String.raw`"\u006fne"`)), /Duplicate reducer/],
      [map(row('{"id":0,"id":1}')), /Duplicate JSON/],
      [map(row('{"@class":"math.BigInt","value":"1","tenant":"east"}')), /round-trip/],
      [map(row('1.0')), /round-trip/], [map(row('-0')), /Lossy/],
      [map(row(String.raw`"\ud800"`)), /surrogate/], [map(row('null')), /Missing key/],
      [map('{"value":42}'), /Invalid JSON aggregation/], ['null', /Invalid JSON aggregation/], ['{}', /Invalid JSON aggregation/],
      ['{"entries":42}', /Invalid JSON aggregation/], [map(row('"one"')).slice(0, -1), /JSON/]
    ]
    for (const [text, error] of cases) {
      await assert.rejects(query(json(text)), error)
      assert.deepEqual(await query(json(map(row('"ok"')))), [{ key: 'ok', value: 42 }])
    }
  })

  it('checks nested reducer keys against the final key filter in both formats', async () => {
    const selection = Filters.always().forKeys(new Set(['one']))
    const { query } = harness(new PofContext())
    const frame = new PofSerializer().serialize({ type: 'Map', value: [
      [{ type: 'String', value: 'other' }, { type: 'Integer', value: 7 }]
    ] })
    await assert.rejects(query(frame, A.priority(reduce()), selection), /Unexpected reducer/)
    const custom = Filters.not(Filters.never())
    custom.toJSON = () => selection.toJSON()
    await assert.rejects(harness().query(json(map(row('"other"'))), A.priority(reduce()), custom), /Unexpected reducer/)
  })

  it('rejects a key handler that drops identity fields while leaving ordinary values unchanged', async () => {
    class TenantKey { constructor (id) { this.id = id } }
    const type = 'test.ReducerTenantKey'
    util.JSONSerializer.addTypeHandler({
      type, handles: value => value instanceof TenantKey,
      replace: value => ({ '@class': type, id: value.id }),
      revive: value => new TenantKey(value.id)
    })
    try {
      const { query } = harness()
      const original = '{"@class":"' + type + '","id":1,"tenant":"east"}'
      await assert.rejects(query(json(map(row(original)))), /round-trip/)
      const result = await query(json(map(row('"one"', original))))
      assert.deepEqual(result, [{ key: 'one', value: new TenantKey(1) }])
    } finally { util.JSONSerializer.typeHandlers.delete(type) }
  })

  it('captures nested reducers before dispatch without treating group labels as cache keys', async () => {
    const { cache, query, finish } = harness()
    const agent = A.count().andThen(A.priority(reduce()))
    const pending = cache.aggregate(agent)
    agent.aggregators[1] = A.count()
    finish(json('[1,' + map(row('9007199254740993')) + ']'))
    const result = await pending
    assert.equal(result[1].entries[0].key.value, 9007199254740993n)
    assert.deepEqual(await query(json(map('{"value":' + map(row('"one"')) + '}')),
      A.groupBy(E.identity(), reduce())), [{ key: null, value: { '@class': 'util.LiteMap', entries: [{ key: 'one', value: 42 }] } }])
    await assert.rejects(query(json('[1]'), A.count().andThen(reduce())), /Invalid JSON aggregation/)
  })

  it('checks explicitly requested identities and never returns data from an error terminal', async () => {
    const { cache, query, finish } = harness()
    await assert.rejects(query(json(map(row('"other"'))), reduce(), ['one']), /Unexpected reducer/)
    await assert.rejects(query(json(map(row('"one"'))), reduce(), []), /Unexpected reducer/)
    assert.deepEqual(await query(json(map('')), reduce(), []), [])
    const pending = cache.aggregate(reduce())
    finish(json(map(row('"one"'))), new Error('denied'))
    await assert.rejects(pending, /denied/)
    assert.deepEqual(await query(json(map(row('"one"'))), reduce(), ['one']), [{ key: 'one', value: 42 }])
  })

  it('bounds JSON result scanning before invoking application factories', async () => {
    const { query } = harness()
    await assert.rejects(query(json('['.repeat(66) + '0' + ']'.repeat(66))), /limit/)
    await assert.rejects(query(Buffer.from([21, 34, 255, 34])), /Invalid JSON/)
  })

  for (const [name, binding, other] of [['primitive', keyType, 'boxed'], ['boxed', boxedKeyType, 'primitive']]) {
    it('validates original embedded POF keys with the ' + name + ' binding', async () => {
      const context = new PofContext([binding])
      const { query } = harness(context)
      const frame = key => Buffer.concat([Buffer.from('155b01', 'hex'), key.subarray(1), Buffer.from('412a', 'hex')])
      for (const value of ['0', '1']) {
        await assert.rejects(query(frame(frames[other + value])), /round-trip/)
        const result = await query(frame(frames[name + value]))
        assert.deepEqual(result, new Map([[new CompositeKey('west', BigInt(value)), 42]]))
      }
      assert.deepEqual(await query(frame(frames.boxed42), A.priority(reduce())),
        new Map([[new CompositeKey('west', 42n), 42]]))
      const duplicate = Buffer.concat([Buffer.from('155b02', 'hex'), frame(frames.boxed42).subarray(3), frame(frames.boxed42).subarray(3)])
      await assert.rejects(query(duplicate), /Duplicate/)
    })
  }

  it('validates nested POF reducers while preserving nullable group labels and other values', async () => {
    const wire = new PofSerializer()
    const { query } = harness(new PofContext([keyType]))
    const reducer = { type: 'Map', value: [[wire.deserialize(frames.boxed1), { type: 'Integer', value: 42 }]] }
    const composite = { type: 'List', value: [{ type: 'Integer', value: 1 }, reducer] }
    await assert.rejects(query(wire.serialize(composite), A.count().andThen(reduce())), /round-trip/)
    const grouped = { type: 'Map', value: [[{ type: 'null' }, reducer]] }
    await assert.rejects(query(wire.serialize(grouped), A.groupBy(E.identity(), reduce())), /round-trip/)
    reducer.value[0][0] = wire.deserialize(frames.primitive1)
    assert.deepEqual(await query(wire.serialize(grouped), A.groupBy(E.identity(), reduce())),
      new Map([[null, new Map([[new CompositeKey('west', 1n), 42]])]]))
  })
})
