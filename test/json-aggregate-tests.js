/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { describe, it } = require('mocha')
const Decimal = require('decimal.js')
const { BytesValue } = require('google-protobuf/google/protobuf/wrappers_pb')
const { Aggregators: A, Extractors: E, JsonIntegerKey, util, pof } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { fixture } = require('./near/fixture')
const self = E.identity()
const json = text => Buffer.from('\x15' + text)
const map = entries => '{"@class":"util.LiteMap","entries":[' + entries + ']}'
const normalize = value => Decimal.isDecimal(value) ? { decimal: value.toString() } :
  value instanceof Map ? new Map([...value].map(([k,v]) => [normalize(k),normalize(v)])) :
    Array.isArray(value) ? value.map(normalize) : value && value.constructor === Object
      ? Object.fromEntries(Object.entries(value).map(([k,v]) => [k,normalize(v)])) : value
const equal = (actual, expected) => assert.deepEqual(normalize(actual), normalize(expected))
const source = readFileSync(join(__dirname, 'pof/AggregateResultFixtures.tsv'))
assert.equal(createHash('sha256').update(source).digest('hex'),
  'e8d37f9644112fc6a55d982fcfa73506cc227c39e997c1af1f21b9bf989c1875')
const frames = Object.fromEntries(source.toString().trim().split('\n').map(line => {
  const [name, json, pof] = line.split('\t')
  return [name, { json: Buffer.from(json, 'hex'), pof: Buffer.from(pof, 'hex') }]
}))

function harness (serializer = new util.JSONSerializer()) {
  const state = fixture(serializer)
  let finish
  state.cache.client.aggregate = (_request, _metadata, _options, reply) => { finish = reply }
  const respond = (bytes, error = null) => finish(error, new BytesValue().setValue(bytes))
  const query = (bytes, agent = A.distinct(self), keys) => {
    const pending = keys === undefined ? state.cache.aggregate(agent) : state.cache.aggregate(keys, agent)
    respond(bytes)
    return pending
  }
  return { ...state, respond, query }
}

describe('Lossless JSON aggregate values', () => {
  it('matches the unchanged Java JSON and POF result pairs', async () => {
    for (const format of ['json', 'pof']) {
      const { query } = harness(format === 'json' ? new util.JSONSerializer() : new PofContext())
      const value = name => frames[name][format]
      equal(await query(value('sum'), A.sum(self)), new Decimal(5))
      const grouped = await query(value('groups'), A.groupBy(self, A.sum(self)))
      equal(grouped, format === 'json'
        ? [{ key: 2, value: new Decimal(2) }, { key: 3, value: new Decimal(3) }]
        : new Map([[2, new Decimal(2)], [3, new Decimal(3)]]))
      equal(await query(value('composite'), A.count().andThen(A.sum(self))), [2, new Decimal(5)])
      assert.deepEqual(await query(value('large')), [9007199254740992n, 9007199254740993n])
      assert.deepEqual(await query(value('bigint')), format === 'json' ? [9007199254740993n, 2n] :
        [new pof.BigInteger(9007199254740993n), new pof.BigInteger(2n)])
      assert.deepEqual(await query(value('null-sum'), A.groupBy(E.key(), A.sum(self))),
        format === 'json' ? [{ key: 'c', value: null }] : new Map([['c', null]]))
      assert.deepEqual(await query(value('null-key'), A.groupBy(self, A.count())),
        format === 'json' ? [{ key: null, value: 1 }] : new Map([[null, 1]]))
    }
  })

  it('retains integer tokens recursively while preserving floating numbers and signed zero', async () => {
    const { query } = harness()
    assert.deepEqual(await query(json('[9007199254740991,9007199254740992,9007199254740993,' +
      '-9007199254740993,9223372036854775807,-9223372036854775808,18446744073709551615]')),
    [9007199254740991,9007199254740992n,9007199254740993n,-9007199254740993n,
      9223372036854775807n,-9223372036854775808n,18446744073709551615n])
    assert.deepEqual(await query(json('[1.0,1.25,1e3,-0,9007199254740992.0]')),
      [1,1.25,1000,-0,9007199254740992])
    const result = await query(json('{"nested":[{"amount":9007199254740993,"empty":null}]}'))
    assert.deepEqual(result, { nested: [{ amount: 9007199254740993n, empty: null }] })
  })

  it('keeps ordinary reads unchanged and uses existing registered value handlers', async () => {
    class Amount { constructor (value) { this.value = value } }
    const type = 'test.AggregateAmount'
    util.JSONSerializer.addTypeHandler({ type, handles: value => value instanceof Amount,
      replace: value => ({ '@class': type, value: value.value }), revive: value => new Amount(value.value) })
    try {
      const { query, cache, single } = harness()
      assert.deepEqual(await query(json('{"@class":"' + type + '","value":9007199254740993}')),
        new Amount(9007199254740993n))
      const reading = cache.get('one')
      single[0].raw(json('9007199254740993'))
      assert.equal(await reading, 9007199254740992)
    } finally { util.JSONSerializer.typeHandlers.delete(type) }
  })

  it('restores only nullable result fields through priority, group and composite shapes', async () => {
    const { query } = harness()
    const sum = A.priority(A.sum(self))
    assert.equal(await query(Buffer.alloc(0), A.min(self)), null)
    await assert.rejects(query(Buffer.alloc(0), A.count().andThen(A.min(self))), /Invalid JSON/)
    await assert.rejects(query(Buffer.alloc(0), A.reduce(self)), /Invalid JSON/)
    assert.deepEqual(await query(json(map('{}')), A.priority(A.groupBy(self, sum))), [{ key: null, value: null }])
    assert.deepEqual(await query(json(map('{"key":null,"value":null}')), A.groupBy(self, sum)), [{ key: null, value: null }])
    const combo = A.count().andThen(A.groupBy(self, A.count().andThen(A.min(self))))
    assert.deepEqual(await query(json('[1,' + map('{"value":[1,null]}') + ']'), combo),
      [1, { '@class': 'util.LiteMap', entries: [{ key: null, value: [1,null] }] }])
    assert.deepEqual(await query(json('[0,null]'), A.count().andThen(A.min(self))), [0,null])
    assert.deepEqual(await query(json(map('{"value":{"name":"only"}}')), A.groupBy(self, A.min(self))),
      [{ key: null, value: { name: 'only' } }])
    assert.deepEqual(await query(json(map('')), A.groupBy(self, A.sum(self))), [])
  })

  it('keeps nullable projections and exact values separate from reducer key identities', async () => {
    const { query } = harness()
    const result = await query(json(map('{"key":9007199254740993,"value":9007199254740993},' +
      '{"key":"nil"}')), A.reduce(self))
    assert.deepEqual(result, [{ key: new JsonIntegerKey(9007199254740993n), value: 9007199254740993n },
      { key: 'nil', value: null }])
    const nested = A.count().andThen(A.priority(A.groupBy(self, A.reduce(self))))
    const rows = '[2,' + map('{"value":' + map('{"key":"one","value":9007199254740993}') + '}') + ']'
    assert.deepEqual(await query(json(rows), nested), [2, { '@class': 'util.LiteMap', entries: [
      { key: null, value: { '@class': 'util.LiteMap', entries: [{ key: 'one', value: 9007199254740993n }] } }
    ] }])
    await assert.rejects(query(json(rows), nested, ['other']), /Unexpected reducer/)
  })

  it('captures the aggregation shape before a caller can mutate it', async () => {
    const { cache, respond } = harness()
    const agent = A.count().andThen(A.groupBy(self, A.sum(self)))
    const pending = cache.aggregate(agent)
    agent.aggregators.splice(0, 2, A.count())
    respond(json('[0,' + map('{}') + ']'))
    assert.deepEqual(await pending, [0, { '@class': 'util.LiteMap', entries: [{ key: null, value: null }] }])
  })

  it('rejects malformed nested shapes and keys before any result value handler runs', async () => {
    const { query } = harness()
    const group = A.groupBy(self, A.count())
    for (const text of ['null','{}','{"entries":1}',map('1'),map('{"key":1,"key":2}')]) {
      await assert.rejects(query(json(text), group), /Invalid JSON|Duplicate JSON/)
    }
    for (const text of ['null','[]','[1]','[1,2,3]']) {
      await assert.rejects(query(json(text), A.count().andThen(A.min(self))), /Invalid JSON/)
    }
    await assert.rejects(query(json(map('{}')), A.groupBy(self, A.reduce(self))), /Invalid JSON/)
    let calls = 0
    const type = 'test.CountAggregateDecode'
    util.JSONSerializer.addTypeHandler({ type, handles: () => false, replace: value => value,
      revive: () => { calls++; return 'decoded' } })
    try {
      const tagged = '{"@class":"' + type + '"}'
      await assert.rejects(query(json('[' + tagged + ',' + map('{"key":"bad"}') + ']'),
        A.min(self).andThen(A.reduce(self)), ['good']), /Unexpected reducer/)
      assert.equal(calls, 0)
    } finally { util.JSONSerializer.typeHandlers.delete(type) }
    assert.equal(await query(json('42'), A.count()), 42)
  })

  it('bounds all JSON aggregates and discards data on a terminal failure', async () => {
    const { query, cache, respond } = harness()
    await assert.rejects(query(json('['.repeat(66)+'0'+']'.repeat(66))), /limit/)
    await assert.rejects(query(json('['+'0,'.repeat(65536)+'0]')), /limit/)
    await assert.rejects(query(Buffer.from([21,34,255,34])), /Invalid JSON/)
    await assert.rejects(query(Buffer.alloc(16 * 1024 * 1024 + 1)), /limit/)
    const pending = cache.aggregate(A.distinct(self))
    respond(frames.large.json, new Error('terminal failure'))
    await assert.rejects(pending, /terminal failure/)
    assert.deepEqual(await query(frames.large.json), [9007199254740992n,9007199254740993n])
  })
})
