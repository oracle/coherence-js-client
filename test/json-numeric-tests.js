/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { BytesValue } = require('google-protobuf/google/protobuf/wrappers_pb')
const { Aggregators: A, Extractors: E, Filters, util } = require('../lib')
const { fixture } = require('./near/fixture')
const self = E.identity()
const frame = token => Buffer.from('\x15' + token)
const json = new util.JSONSerializer()
const ops = ['longMin', 'longMax', 'longSum', 'doubleMin', 'doubleMax', 'doubleSum', 'doubleAverage']
const alias = name => ({ '@class': 'util.aggregator.' + name, extractor: self, parallel: false })

function answer (agent, token) {
  const { cache } = fixture(json)
  cache.client.aggregate = (_request, _metadata, _options, done) => {
    const bytes = typeof token === 'string' ? frame(token) : token
    done(null, bytes && new BytesValue().setValue(bytes))
  }
  return cache.aggregate(agent)
}

describe('Public JSON numeric aggregators', () => {
  it('emits the seven short aliases, extractor and parallel flag at every depth', () => {
    const factory = new util.RequestFactory('numeric', '', json)
    const encode = agent => json.deserialize(factory.aggregate(agent).getAggregator_asU8())
    for (const op of ops) {
      const agent = A[op](self)
      const expected = { '@class': 'aggregator.' + op[0].toUpperCase() + op.slice(1),
        extractor: { '@class': 'extractor.IdentityExtractor' }, parallel: false }
      assert.deepEqual(encode(agent), expected)
      assert.equal(Object.keys(encode(agent))[0], '@class')
      assert.deepEqual(encode(A.priority(A.groupBy(self, agent.andThen(A.count())))).aggregator.aggregator.aggregators[0], expected)
      assert.deepEqual(encode(A[op]('child.n')).extractor, json.deserialize(json.serialize(E.chained('child.n'))))
    }
  })

  it('preserves exact signed Long tokens including small values, both bounds and null', async () => {
    for (const op of ops.slice(0, 3)) {
      for (const n of [0n, 1n, -1n, 2n ** 61n + 1n, -(2n ** 63n), 2n ** 63n - 1n]) {
        assert.equal(await answer(A[op](self), String(n)), n)
      }
      assert.equal(await answer(A.priority(A[op](self)), 'null'), null)
    }
  })

  it('preserves finite doubles, negative zero and the three quoted Java nonfinite values', async () => {
    for (const op of ops.slice(3)) {
      for (const [token, expected] of [['-0.0', -0], ['0', 0], ['-2.5', -2.5], ['4.9E-324', Number.MIN_VALUE],
        ['1.7976931348623157E308', Number.MAX_VALUE], ['"NaN"', NaN], ['"Infinity"', Infinity],
        ['"-Infinity"', -Infinity], ['null', null]]) {
        assert.equal(await answer(A[op](self), token), expected)
      }
    }
  })

  it('uses final aliases, keeps nullable groups and leaves ordinary strings untouched', async () => {
    const opaque = { '@class': 'example.String' }
    const group = A.groupBy(self, A.priority(A.doubleSum(self)))
    const mixed = { toJSON: () => ({ '@class': 'util.aggregator.CompositeAggregator',
      aggregators: [alias('LongMax'), alias('DoubleMax'), opaque, group, A.reduce(self)] }) }
    const token = '[7,"NaN","NaN",{"entries":[{"key":"Infinity","value":"-Infinity"},{}]},' +
      '{"entries":[{"key":"one","value":"Infinity"}]}]'
    assert.deepEqual(await answer(mixed, token), [7n, NaN, 'NaN',
      { entries: [{ key: 'Infinity', value: -Infinity }, { key: null, value: null }] },
      { entries: [{ key: 'one', value: 'Infinity' }] }])
    assert.equal(await answer({ toJSON: () => opaque }, '"Infinity"'), 'Infinity')
    assert.equal(json.deserialize(frame('"NaN"')), 'NaN')
    assert.equal(json.deserialize(frame('7')), 7)
  })

  it('captures numeric positions once before application code can reorder the children', async () => {
    const { cache } = fixture(json)
    const control = A.longSum(self).andThen(A.doubleMax(self))
    let encodes = 0
    cache.client.aggregate = (_request, _metadata, _options, done) => {
      control.aggregators.reverse()
      done(null, new BytesValue().setValue(frame('[7,"Infinity"]')))
    }
    const custom = { toJSON () { encodes++; return control } }
    assert.deepEqual(await cache.aggregate(custom), [7n, Infinity])
    assert.equal(encodes, 1)
  })

  it('rejects invalid scalars and missing v0 frames without coercion', async () => {
    for (const [op, bad] of [['longSum', ['"7"', '7.0', '1e3', '9223372036854775808', '-9223372036854775809']],
      ['doubleAverage', ['"7.5"', '"nan"', '"Inf"', '"+Infinity"', '1e309']]]) {
      const agent = A.priority(A[op](self))
      for (const token of [...bad, '{}', '[]', 'true', '{"@class":"math.BigInt","value":"1"}', undefined, Buffer.alloc(0)]) {
        await assert.rejects(answer(agent, token), /JSON (Long|Double|numeric)/)
      }
    }
  })

  it('validates every scoped scalar before invoking application readers', async () => {
    let calls = 0
    const type = 'test.NumericSentinel'
    util.JSONSerializer.addTypeHandler({ type, handles: () => false, revive () { calls++; return 0 } })
    try {
      const agent = A.count().andThen(A.groupBy(self, A.longSum(self)))
      await assert.rejects(answer(agent, '[{"@class":"' + type + '"},{"entries":[{"value":1.0}]}]'), /JSON Long/)
      assert.equal(calls, 0)
    } finally { util.JSONSerializer.typeHandlers.delete(type) }
  })

  it('checks the encoded extractor and excludes primitives from maintained definitions', async () => {
    const { cache } = fixture(json)
    cache.client.waitForReady = cache.client.aggregate = assert.fail
    const control = alias('DoubleSum')
    for (const extractor of [undefined, null, { toJSON: () => null }, Filters.always()]) {
      const bad = { toJSON: () => ({ ...control, extractor }) }
      await assert.rejects(cache.aggregate([], A.count().andThen(bad)), /extractor/)
    }
    const invalid = { toJSON: () => ({ ...control, parallel: 'false' }) }
    await assert.rejects(cache.aggregate(invalid), /parallel/)
    const agent = A.count()
    agent.toJSON = () => control
    assert.throws(() => cache.continuousAggregation(Filters.always(), agent), /Unsupported continuous/)
  })

  it('reports the original server failure without retrying or switching arithmetic', async () => {
    const { cache } = fixture(json)
    const sent = []
    cache.client.aggregate = (request, _metadata, _options, done) => {
      sent.push(json.deserialize(request.getAggregator_asU8())['@class'])
      done(new Error('missing server alias'))
    }
    await assert.rejects(cache.aggregate(A.longMax(self)), /missing server alias/)
    assert.deepEqual(sent, ['aggregator.LongMax'])
  })
})
