/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { BytesValue } = require('google-protobuf/google/protobuf/wrappers_pb')
const { Aggregators: A, Extractors: E, Filters, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { fixture } = require('./near/fixture')
const self = E.identity()
const reduce = () => A.reduce(self)
const asJson = value => Buffer.from('\x15' + JSON.stringify(value))
const map = entries => ({ '@class': 'util.LiteMap', entries: entries.map(([key, value]) => ({ key, value })) })
const alias = node => ({ toJSON: () => node })

function harness (codec = new util.JSONSerializer()) {
  const { cache } = fixture(codec)
  let reply, sent
  cache.client.aggregate = (request, _metadata, _options, finish) => {
    sent = Buffer.from(request.getAggregator_asU8())
    reply = finish
  }
  const query = (agent, bytes, keys = ['one']) => {
    const result = cache.aggregate(keys, agent)
    reply(null, bytes && new BytesValue().setValue(bytes))
    return result
  }
  return { query, sent: () => sent }
}

describe('Encoded aggregate integrity', () => {
  it('checks byte-identical application aliases, nested arity and final filter membership', async () => {
    const { query, sent } = harness()
    const row = asJson(map([['one', 42]]))
    const agent = reduce()
    await query(agent, row)
    const original = sent()
    let calls = 0
    const custom = { toJSON () { calls++; return agent } }
    await assert.rejects(query(custom, asJson(map([['other', 42]]))), /Unexpected reducer/)
    assert.deepEqual(sent(), original)
    assert.equal(calls, 1)
    const wrapped = alias({ '@class': 'util.aggregator.PriorityAggregator',
      aggregator: { '@class': 'util.aggregator.CompositeAggregator', aggregators: [
        A.count(), { '@class': 'util.aggregator.ReducerAggregator', extractor: self }
      ] } })
    await assert.rejects(query(wrapped, asJson([1])), /Invalid JSON aggregation/)
    await assert.rejects(query(wrapped, asJson([1, map([['one', 1], ['one', 2]])])), /Duplicate reducer/)
    const filter = Filters.not(Filters.never())
    filter.toJSON = () => Filters.always().forKeys(new Set(['one'])).toJSON()
    await assert.rejects(query(wrapped, asJson([1, map([['other', null]])]), filter), /Unexpected reducer/)
    await assert.rejects(query(custom, row, []), /Unexpected reducer/)
    assert.deepEqual(await query(custom, row), [{ key: 'one', value: 42 }])
  })

  it('distinguishes a missing map or composite from legitimate empty, nullable and opaque results', async () => {
    const { query } = harness()
    for (const agent of [reduce(), A.groupBy(self, A.count())]) {
      for (const value of [{ '@class': 'example.Opaque' }, { entries: null }, null]) {
        await assert.rejects(query(agent, asJson(value)), /Invalid JSON aggregation/)
      }
      assert.deepEqual(await query(agent, asJson(map([]))), [])
    }
    await assert.rejects(query(A.count().andThen(A.count()), undefined), /Missing/)
    assert.deepEqual(await query(alias(reduce()), asJson(map([['one', undefined]]))), [{ key: 'one', value: null }])
    const opaque = { entries: 'application data', key: null }
    const custom = reduce()
    custom.toJSON = () => ({ '@class': 'example.Custom', aggregator: reduce() })
    assert.deepEqual(await query(custom, asJson(opaque)), opaque)
  })

  it('checks all nested JSON keys before decoding application values', async () => {
    const { query } = harness()
    const type = 'test.AggregateIntegrity'
    let reads = 0
    util.JSONSerializer.addTypeHandler({ type, handles: () => false, revive () { reads++ } })
    try {
      const group = A.groupBy(self, A.priority(reduce()))
      const rows = map([[undefined, map([['one', { '@class': type }]])], [2, map([['one', 3]])]])
      await assert.rejects(query(alias(group), asJson(rows)), /Duplicate reducer/)
      assert.equal(reads, 0)
    } finally { util.JSONSerializer.typeHandlers.delete(type) }
  })

  it('checks raw JSON identities before application key handlers run', async () => {
    class Key { constructor (id) { this.id = id } }
    const type = 'test.AggregateKey'
    let reads = 0
    util.JSONSerializer.addTypeHandler({ type, handles: value => value instanceof Key,
      replace: value => ({ '@class': type, id: value.id }),
      revive: value => { reads++; return new Key(value.id) } })
    try {
      const { query } = harness()
      const key = new Key('one')
      const first = { '@class': type, id: 'one' }
      const second = { '@class': type, id: 'two' }
      const wrong = map([[first, 7], [second, 42]])
      await assert.rejects(query(alias(reduce()), asJson(wrong)), /Unexpected reducer/)
      const duplicate = Buffer.from(asJson(wrong).toString().replace('"two"', '"\\u006fne"'))
      await assert.rejects(query(alias(reduce()), duplicate, Filters.always()), /Duplicate reducer/)
      assert.equal(reads, 0)
      const valid = asJson(map([[first, 7]]))
      assert.deepEqual(await query(alias(reduce()), valid, Filters.always()), [{ key, value: 7 }])
      assert.ok(reads > 0)
    } finally { util.JSONSerializer.typeHandlers.delete(type) }
  })

  for (const format of ['json', 'pof']) {
    it('shares key scope across groups but isolates reused composite children on ' + format, async () => {
      const codec = format === 'json' ? new util.JSONSerializer() : new PofContext()
      const { query } = harness(codec)
      const rows = format === 'json' ? map : pairs => new Map(pairs)
      const reducer = reduce()
      const twice = reducer.andThen(reducer)
      const grouped = A.priority(A.groupBy(self, twice))
      const one = rows([['one', null]]), two = rows([['two', 3]])
      const valid = rows([[null, [one, one]], [2, [two, two]]])
      const duplicate = rows([[null, [one, one]], [2, [two, one]]])
      await assert.rejects(query(grouped, codec.serialize(duplicate), ['one', 'two']), /Duplicate reducer/)
      const result = await query(grouped, codec.serialize(valid), ['one', 'two'])
      assert.deepEqual(result, format === 'json' ? valid.entries : valid)
      await assert.rejects(query(A.count().andThen(A.count()), codec.serialize([1])), /composite|aggregation/)
    })

    it('uses the encoded reduction when the selector changes the aggregator after encoding on ' + format, async () => {
      const codec = format === 'json' ? new util.JSONSerializer() : new PofContext()
      const { query } = harness(codec)
      const agent = A.count().andThen(reduce())
      function * keys () { agent.aggregators[1] = A.count(); yield 'one' }
      const other = [['other', 42]]
      const data = codec.serialize([1, format === 'json' ? map(other) : new Map(other)])
      await assert.rejects(query(agent, data, keys()), /Unexpected reducer/)
    })
  }

  it('rejects duplicate POF keys in different groups before calling any result factory', async () => {
    class Result {}
    let reads = 0
    const codec = new PofContext([{ typeId: 10111, version: 0, ctor: Result, properties: [],
      create () { reads++; return new Result() } }])
    const { query } = harness(codec)
    const grouped = A.groupBy(self, reduce())
    const rows = new Map([[1, new Map([['one', new Result()]])], [2, new Map([['one', null]])]])
    const encoded = codec.serialize(rows)
    reads = 0
    await assert.rejects(query(grouped, encoded), /Duplicate reducer/)
    assert.equal(reads, 0)
  })
})
