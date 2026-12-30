/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { Aggregators: A, aggregator, Extractors: E, Filters, SafeComparator, InverseComparator,
  ExtractorComparator, ChainedComparator, util, pof } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')
const { NamedCacheClient } = require('../lib/named-cache-client')
const { defineAggregation } = require('../lib/continuous-aggregation')
const fixtures = require('./pof/fixtures')
const frames = fixtures('Numeric', '908c6557b1fda6002f5b01e6585b15ffd1c933b92261410176d7be8308254c0a')
const context = new PofContext(), wire = new PofSerializer(), self = E.identity()
const factory = new util.RequestFactory('numeric', '', context)
const primitive = ['longSum', 'longMin', 'longMax', 'doubleSum', 'doubleAverage', 'doubleMin', 'doubleMax']
function mock (reply, serializer = context) {
  return Object.assign(Object.create(NamedCacheClient.prototype), {
    serializer, requestFactory: new util.RequestFactory('numeric', '', serializer),
    client: { waitForReady: (_, done) => done(), aggregate: reply },
    session: { options: { readyTimeoutInMillis: 1000 }, callOptions: () => ({}) }
  })
}
function result (bytes, agent, serializer) {
  return mock((...args) => args.at(-1)(null, bytes === undefined ? undefined : { getValue_asU8: () => bytes }), serializer).aggregate(agent)
}
const node = (type, value) => ({ type, value })
const encode = (type, value) => wire.serialize(node(type, value))

describe('Explicit numeric aggregations', () => {
  it('matches all twelve unchanged Java controls and results', async () => {
    const actual = Object.fromEntries(primitive.map(name => [name, factory.aggregate(A[name](self)).getAggregator_asU8()]))
    for (const name of ['comparableMin', 'comparableMax']) {
      actual[name] = factory.aggregate(A[name](self, new InverseComparator())).getAggregator_asU8()
    }
    for (const name of ['sumResult', 'overflowResult', 'averageResult']) actual[name] = wire.serialize(wire.deserialize(frames[name]))
    fixtures.checkFrames(frames, actual)
    assert.equal(await result(frames.sumResult, A.longSum(self)), 2n ** 61n + 1n)
    assert.equal(await result(frames.overflowResult, A.longSum(self)), -(2n ** 63n))
    assert.equal(await result(frames.averageResult, A.doubleAverage(self)), -0.75)
  })

  it('rejects every explicit primitive on JSON, including nested controls before dispatch', async () => {
    const json = new util.JSONSerializer()
    const cache = mock(() => assert.fail('unexpected dispatch'), json)
    for (const name of primitive) {
      const agent = A[name](self)
      for (const wrapped of [agent, A.priority(agent), A.count().andThen(agent), A.groupBy(self, agent)]) {
        assert.throws(() => json.serialize(wrapped), /require POF/)
        await assert.rejects(cache.aggregate(wrapped), /require POF/)
      }
    }
  })

  it('validates value comparators and retains @class-first JSON without numeric coercion', async () => {
    const json = new util.JSONSerializer()
    const order = new SafeComparator(new ChainedComparator([
      new ExtractorComparator(E.extract('length()')), new InverseComparator()
    ]), false)
    for (const name of ['comparableMin', 'comparableMax']) {
      const agent = A[name](self, order)
      const value = JSON.parse(json.serialize(agent).subarray(1))
      assert.equal(Object.keys(value)[0], '@class')
      assert.equal(value['@class'], 'aggregator.' + (name === 'comparableMin' ? 'ComparableMin' : 'ComparableMax'))
      assert.equal(value.comparator.nullFirst, false)
      factory.aggregate(agent)
      assert.equal(await result(json.serialize('001'), agent, json), '001')
      for (const bad of [null, {}, { '@class': 'comparator.EntryComparator' }, new InverseComparator({ '@class': 'comparator.Custom' }),
        new ExtractorComparator(E.multi('a,b')), new ExtractorComparator(E.extract('substring', [1]))]) {
        assert.throws(() => A[name](self, bad), /comparator/i)
      }
    }
    for (const name of primitive) for (const bad of [null, undefined, '', 'a..b', {}]) assert.throws(() => A[name](bad))
    class Other extends aggregator.LongSumAggregator {}
    assert.throws(() => factory.aggregate(new Other(self)), /Unsupported POF/)
    const mutable = E.extract('length()')
    const frozen = A.comparableMin(self, new ExtractorComparator(mutable))
    mutable.params = [1]
    assert.throws(() => factory.aggregate(frozen), /comparator/i)
    assert.throws(() => json.serialize(frozen), /comparator/i)
    const cycle = E.chained('owner.length()')
    cycle.extractors.push(cycle)
    assert.throws(() => A.comparableMin(self, new ExtractorComparator(cycle)), /comparator/i)
  })

  it('keeps nullable primitive types and exact nested results', async () => {
    for (const name of primitive) {
      assert.equal(await result(encode('null'), A[name](self)), null)
      assert.equal(await result(Buffer.alloc(0), A[name](self)), null)
      if (name.startsWith('long')) {
        for (const n of [0n, -1n, 2n ** 60n + 1n]) assert.equal(await result(encode('Long', n), A[name](self)), n)
        await assert.rejects(result(frames.averageResult, A[name](self)), /Expected POF Long/)
      } else {
        for (const n of [0, -0, 1, -0.75, Infinity, -Infinity, NaN]) {
          assert.ok(Object.is(await result(encode('Double', n), A[name](self)), n))
        }
        for (const n of [NaN, Infinity, -Infinity]) assert.ok(Object.is(await result(encode('Compact', n), A[name](self)), n))
        await assert.rejects(result(frames.sumResult, A[name](self)), /Expected POF Double/)
      }
    }
    const agent = A.priority(A.longSum(self).andThen(A.doubleMax(self)))
    const reply = encode('Object[]', [node('Long', 9n), node('Double', 1)])
    assert.deepEqual(await result(reply, agent), [9n, 1])
    const group = A.groupBy(self, agent)
    assert.deepEqual(await result(encode('Map', [[node('Long', 1n), wire.deserialize(reply)]]), group), new Map([[1n, [9n, 1]]]))
    assert.deepEqual(await result(wire.serialize({ type: 'UserType', typeId: 17, version: 0, fields: [] }), group), new Map())
    for (const nested of [agent, group]) await assert.rejects(result(Buffer.alloc(0), nested), /numeric/)
    await assert.rejects(result(encode('Object[]', [node('Long', 9n)]), agent), /composite/)
    await assert.rejects(result(wire.serialize({ type: 'Object[]', elementType: 'String',
      value: [node('String', 'nine'), node('String', 'one')] }), agent), /composite/)
    await assert.rejects(result(encode('Map', [[node('String', 'x'), node('Long', 1n)]]), group), /composite/)
    // Existing value and generic result decoding still preserve an integral Double wrapper.
    assert.ok(context.deserializeResult(encode('Double', 1)) instanceof pof.Float64)
  })

  it('rejects unexpected numeric replies before readers, freezes nested expectations and permits reuse', async () => {
    let readers = 0
    class Value {}
    const ctx = new PofContext([{ typeId: 10020, version: 0, ctor: Value, properties: [], create: () => { readers++; return new Value() } }])
    const data = ctx.serialize(new Value())
    for (const agent of [A.longSum(self), A.doubleMax(self), A.priority(A.longSum(self)), A.groupBy(self, A.longSum(self))]) {
      await assert.rejects(result(data, agent, ctx))
      await assert.rejects(result(undefined, agent, ctx), /Missing POF/)
    }
    assert.equal(readers, 0)
    const agent = A.longSum(self).andThen(A.doubleMax(self))
    const cache = mock((...args) => {
      agent.aggregators.reverse()
      args.at(-1)(null, { getValue_asU8: () => encode('Object[]', [node('Long', 1n), node('Double', 2)]) })
    })
    assert.deepEqual(await cache.aggregate(agent), [1n, 2])
    let bad = true
    cache.client.aggregate = (...args) => args.at(-1)(null, { getValue_asU8: () => bad ? frames.averageResult : frames.sumResult })
    await assert.rejects(cache.aggregate(A.longSum(self)))
    bad = false
    assert.equal(await cache.aggregate(A.longSum(self)), 2n ** 61n + 1n)
  })

  it('leaves default aggregators and maintained definitions unchanged', () => {
    assert.equal(A.sum(self)['@class'], 'aggregator.BigDecimalSum')
    assert.equal(A.average(self)['@class'], 'aggregator.BigDecimalAverage')
    for (const agent of [...primitive.map(name => A[name](self)), A.comparableMin(self, new SafeComparator()), A.comparableMax(self, new SafeComparator())]) {
      assert.throws(() => defineAggregation({}, {}, new AbortController().signal, Filters.always(), agent, () => null), /Unsupported continuous/)
    }
  })
})
