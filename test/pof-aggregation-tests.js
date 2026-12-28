/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const Decimal = require('decimal.js')
const { util, aggregator, Aggregators: A, Extractors, Filters } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')
const fixtures = require('./pof/fixtures')
const frames = fixtures('Aggregation', '18ee6426fb639e2e6d655b04ee82907fbf5991b4e2e76a1f4dce65d63831f357')
const context = new PofContext()
const factory = new util.RequestFactory('aggregation', '', context)
const self = Extractors.identity()
const aggregate = value => factory.aggregate(value).getAggregator_asU8()
const wire = new PofSerializer()

describe('POF aggregation controls and results', () => {
  it('pins all supported request fields and the unsupported QueryRecorder boundary', () => {
    const requests = {
      min: A.min(self), max: A.max(self), sum: A.sum(self), average: A.average(self),
      distinct: A.distinct(self), top: A.top(2), largeTop: A.top(23), rank: A.top(1).orderBy('balance').ascending(),
      group: A.groupBy(self, A.count()), having: A.groupBy(self, A.count(), Filters.greater(self, 1)),
      priority: A.priority(A.count()), schedule: A.priority(A.count(), aggregator.Schedule.FIRST, -1, 2000),
      compact: A.priority(A.count(), aggregator.Schedule.FIRST, 1, 22),
      reduce: A.reduce(self), composite: A.count().andThen(A.sum(self))
    }
    const results = ['topResult', 'sumResult', 'averageResult', 'largeResult', 'emptyDistinct', 'emptyReduce']
    const actual = Object.fromEntries(Object.entries(requests).map(([name, value]) => [name, aggregate(value)]))
    assert.throws(() => aggregate(A.record()), /Unsupported POF aggregator/)
    assert.equal(wire.deserialize(frames.record).typeId, 251)
    for (const name of [...results, 'record']) actual[name] = wire.serialize(wire.deserialize(frames[name]))
    fixtures.checkFrames(frames, actual)
    assert.deepEqual(context.deserializeResult(frames.topResult), [1n, 0n])
    assert.deepEqual(context.deserializeResult(frames.emptyDistinct), [])
    assert.deepEqual(context.deserializeResult(frames.emptyReduce), new Map())
    for (const key of ['topResult', 'sumResult', 'averageResult', 'largeResult']) {
      assert.deepEqual(context.serialize(context.deserialize(frames[key])), frames[key])
    }
    for (const key of ['emptyDistinct', 'emptyReduce']) assert.throws(() => context.deserialize(frames[key]), /POF/)
  })

  it('preserves decimal precision and scale without JS number conversion', () => {
    for (const [key, expected, scale] of [
      ['sumResult', '12.50', 2], ['averageResult', '1.66666667', 8],
      ['largeResult', '-123456789012345678901234567890.1234', 4]
    ]) {
      const value = context.deserializeResult(frames[key])
      assert.ok(Decimal.isDecimal(value))
      assert.equal(value.scale, scale)
      assert.equal(value.unscaled, BigInt(expected.replace('.', '')))
      assert.equal(value.toFixed(value.scale), expected)
    }
  })

  it('keeps Java exponents independent of application decimal.js settings', () => {
    const maxE = Decimal.maxE
    try {
      Decimal.set({ maxE: 5 })
      const result = context.deserializeResult(frames.largeResult)
      assert.equal(result.toFixed(4), '-123456789012345678901234567890.1234')
    } finally {
      Decimal.set({ maxE })
    }
  })

  it('rejects malformed decimals, duplicate map keys, malformed arrays and invalid empty results', () => {
    for (const hex of ['155701', '154780dac40900', '154701a101', '154900', '150b0140', '151100006440', '155b02410164410164']) {
      assert.throws(() => context.deserializeResult(Buffer.from(hex, 'hex')), /POF/, hex)
    }
    for (const [type, precision, maximum] of [['Decimal32', 7, 96], ['Decimal64', 16, 384], ['Decimal128', 34, 6144]]) {
      const limit = 10n ** BigInt(precision)
      for (const scale of [1 - maximum, maximum]) {
        const node = { type, unscaled: 1n - limit, scale }
        assert.deepEqual(wire.deserialize(wire.serialize(node)), node)
      }
      assert.throws(() => wire.serialize({ type, unscaled: limit, scale: 0 }), /decimal/)
      assert.throws(() => wire.serialize({ type, unscaled: 0n, scale: maximum + 1 }), /decimal/)
    }
  })

  it('checks bounds, nested controls and priority values before issuing an RPC', () => {
    const cyclic = A.priority(A.count())
    cyclic.aggregator = cyclic
    const badOrder = A.top(1)
    badOrder.comparator = { '@class': 'comparator.InverseComparator' }
    for (const value of [A.top(0), A.top(-1), A.top(2 ** 31), A.top(true), badOrder, cyclic,
      A.sum(null), A.groupBy(Extractors.multi('owner,balance'), A.count()), A.groupBy(self, A.script('js', 'x', [])),
      A.priority(A.count(), 3), A.priority(A.count(), 0, -2), A.priority(A.count(), 0, 0, 2 ** 53),
      new aggregator.CompositeAggregator([]), A.count().andThen(A.record())]) {
      assert.throws(() => aggregate(value), /POF/)
    }
  })
})
