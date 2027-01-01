/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { describe, it } = require('mocha')
const { RequestError } = require('../../lib/v1/transport')
const Decimal = require('decimal.js')
const { Session, Aggregators: A, Extractors: E, Filters, InverseComparator, SafeComparator,
  ExtractorComparator, ChainedComparator, pof } = require('../../lib')
const self = E.identity()
const primitive = ['longSum', 'longMin', 'longMax', 'doubleSum', 'doubleAverage', 'doubleMin', 'doubleMax']
// Test evidence only: this exact old Java class starts at positive Double.MIN_VALUE.
// All other classes must return the correct negative/zero maximum. No client correction.
const oldDoubleMax = process.env.CE_DOUBLE_MAX_CLASS === '9f661802f44e00a690eeca49901399f2244e3ee7e21a38834408d423935a1d50'

// The test harness inspects the actual Java classpath. Client dispatch never
// guesses support from a version or retries with a different aggregator.
const aliases = process.env.CE_JSON_NUMERIC
const oldDoubleMin = process.env.CE_DOUBLE_MIN_CLASS === 'e1bac5963b734866c8c6b563f857900f1e222dbd50b6d8f8d915edf00f3f660d'

async function legacyJson (cache, cacheProtocol) {
  await cache.set('small', 7)
  const error = cacheProtocol === 'v1' ? RequestError : { code: 13 }
  for (const op of primitive) {
    const agent = A[op](self)
    for (const control of [agent, A.priority(agent), A.count().andThen(agent), A.groupBy(self, agent)]) {
      await assert.rejects(cache.aggregate(control), error)
    }
    assert.equal(await cache.get('small'), 7)
  }
  assert.equal(await cache.aggregate(A.count()), 1)
}

async function publicNumbers (cache, cacheProtocol, format) {
  for (const op of primitive) assert.equal(await cache.aggregate(A[op](self)), null)
  const wide = 2n ** 60n
  const values = {
    nil: null, hi: wide + 1n, lo: wide, max: 2n ** 63n - 1n, one: 1n, seven: 7n,
    two: 2, four: 4, neg: -2.5, pos: 1, zero: 0, negativeZero: -0, inf: Infinity, negInf: -Infinity, nan: NaN
  }
  // Use independent POF sessions to seed exact Java types, including values
  // that an ordinary JSON data write cannot represent, and witness each input.
  const writer = new Session({ cacheProtocol, format: 'pof' })
  const reader = new Session({ cacheProtocol: 'v0', format: 'pof' })
  try {
    const source = writer.getCache(cache.name)
    const peer = reader.getCache(cache.name)
    for (const [key, value] of Object.entries(values)) {
      const double = typeof value === 'number' && key !== 'two' && key !== 'four'
      await source.set(key, double ? new pof.Float64(value) : value)
      assert.equal(await peer.has(key), true)
      const stored = await peer.get(key)
      assert.equal(stored instanceof pof.Float64 || stored instanceof pof.Compact ? stored.value : stored, value)
    }
  } finally { await Promise.all([writer.close(), reader.close()]) }

  const results = { longSum: 2n * wide + 1n, longMin: wide, longMax: wide + 1n,
    doubleSum: -1.5, doubleAverage: -0.75, doubleMin: -2.5, doubleMax: 1 }
  for (const op of primitive) {
    const agent = A[op](self)
    const long = op.startsWith('long')
    const keys = long ? ['hi', 'lo', 'nil'] : ['neg', 'pos', 'nil']
    const target = results[op]
    assert.equal(await cache.aggregate(['nil'], agent), null)
    assert.equal(await cache.aggregate([], A.priority(agent)), null)
    assert.equal(await cache.aggregate(keys, agent), target)
    assert.equal(await cache.aggregate(keys, A.priority(agent)), target)
    assert.deepEqual(await cache.aggregate(keys, agent.andThen(agent)), [target, target])
    const group = await cache.aggregate([long ? 'seven' : 'neg'], A.groupBy(self, agent))
    const value = long ? 7n : -2.5
    assert.deepEqual(group, format === 'json' ? [{ key: Number(value), value }] : new Map([[value, value]]))
  }
  assert.equal(await cache.aggregate(['max', 'one'], A.longSum(self)), -(2n ** 63n))
  assert.equal(await cache.aggregate(['seven'], A.longMax(self)), 7n)
  assert.equal(await cache.aggregate(['neg'], A.longMin(self)), -2n)
  assert.equal(await cache.aggregate(['zero', 'negativeZero'], A.doubleMin(self)), -0)
  assert.equal(await cache.aggregate(['zero', 'negativeZero'], A.doubleMax(self)), 0)
  for (const op of primitive.filter(name => name.startsWith('double'))) {
    for (const key of ['zero', 'negativeZero', 'inf', 'negInf', 'nan']) {
      let target = values[key]
      if (key === 'negativeZero' && (op === 'doubleSum' || op === 'doubleAverage')) target = 0
      // Before first-value initialization, DoubleMin starts at Double.MAX_VALUE.
      if (key === 'inf' && op === 'doubleMin' && oldDoubleMin) target = Number.MAX_VALUE
      assert.equal(await cache.aggregate([key], A[op](self)), target, op + ' ' + key)
    }
  }
  assert.deepEqual(await cache.aggregate(['inf'], A.priority(A.doubleSum(self).andThen(A.doubleAverage(self)))),
    [Infinity, Infinity])
  for (const [op, expected] of [['sum', 6], ['average', 3]]) {
    const decimal = await cache.aggregate(['two', 'four'], A[op](self))
    assert.ok(Decimal.isDecimal(decimal) && decimal.eq(expected))
  }
  assert.equal(await cache.aggregate(A.count()), Object.keys(values).length)
  if (format === 'json') {
    await cache.clear()
    await cache.set('row', { n: 7 })
    assert.equal(await cache.aggregate(Filters.equal('n', 7), A.longSum('n')), 7n)
    assert.equal(await cache.aggregate(A.doubleAverage('n')), 7)
  }
}

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['pof', 'java']) {
  describe(cacheProtocol + ' explicit numeric aggregation ' + format + ' to ' + storage, function () {
    this.timeout(30000)
    it('preserves primitive precision and comparator extrema', async () => {
      const session = new Session({ cacheProtocol, format })
      const cache = session.getCache(storage + '-numeric-' + randomUUID())
      try {
        const reverse = new InverseComparator()
        assert.equal(await cache.aggregate(A.comparableMin(self, reverse)), null)
        await cache.setAll(new Map([['a', 'apple'], ['b', 'pear'], ['null', null]]))
        assert.equal(await cache.aggregate(A.comparableMin(self, reverse)), 'pear')
        assert.equal(await cache.aggregate(A.comparableMax(self, reverse)), 'apple')
        assert.equal(await cache.aggregate(['a'], A.comparableMin(self, reverse)), 'apple')
        assert.equal(await cache.aggregate(Filters.never(), A.comparableMax(self, reverse)), null)
        const byLength = new SafeComparator(new ChainedComparator([
          new ExtractorComparator(E.extract('length()')), new InverseComparator()
        ]), false)
        await cache.clear()
        await cache.setAll(new Map([['a', 'a'], ['b', 'bb'], ['c', 'cc'], ['null', null]]))
        assert.equal(await cache.aggregate(A.comparableMax(self, byLength)), 'bb')
        assert.equal(await cache.aggregate(A.comparableMin(self, byLength)), 'a')
        await cache.clear()
        assert.ok(aliases === 'true' || aliases === 'false', 'Missing numeric alias inventory')
        if (aliases === 'true') await publicNumbers(cache, cacheProtocol, format)
        else if (format === 'json') await legacyJson(cache, cacheProtocol)
        console.log('PUBLIC_NUMERIC', cacheProtocol, format, storage,
          aliases === 'true' ? 'qualified' : format === 'json' ? 'legacy-error' : 'pof')
        if (format === 'pof') {
          await cache.clear()
          for (const name of primitive) assert.equal(await cache.aggregate(A[name](self)), null)
          await cache.set('null', null)
          for (const name of primitive) assert.equal(await cache.aggregate(A[name](self)), null)
          const wide = 2n ** 60n
          await cache.setAll(new Map([['a', wide + 1n], ['b', wide], ['c', -wide]]))
          assert.equal(await cache.aggregate(['a', 'b'], A.longSum(self)), 2n * wide + 1n)
          assert.equal(await cache.aggregate(Filters.greater(self, 0n), A.priority(A.longSum(self))), 2n * wide + 1n)
          assert.equal(await cache.aggregate(A.longMin(self)), -wide)
          assert.equal(await cache.aggregate(A.longMax(self)), wide + 1n)
          assert.deepEqual(await cache.aggregate(A.longSum(self).andThen(A.doubleSum(self))), [wide + 1n, Number(wide)])
          const prior = await cache.aggregate(['a', 'b'], A.sum(self))
          assert.ok(Decimal.isDecimal(prior) && prior.eq((2n * wide).toString()))
          await cache.clear()
          await cache.setAll(new Map([['a', wide + 1n], ['b', wide + 1n]]))
          assert.deepEqual(await cache.aggregate(A.groupBy(self, A.longSum(self))), new Map([[wide + 1n, 2n * wide + 2n]]))
          await cache.setAll(new Map([['a', 2n ** 63n - 1n], ['b', 1]]))
          assert.equal(await cache.aggregate(A.longSum(self)), -(2n ** 63n))
          await cache.setAll(new Map([['a', -2.5], ['b', new pof.Float32(1)]]))
          assert.equal(await cache.aggregate(A.doubleMin(self)), -2.5)
          assert.equal(await cache.aggregate(A.doubleMax(self)), 1)
          assert.equal(await cache.aggregate(A.doubleSum(self)), -1.5)
          assert.equal(await cache.aggregate(A.doubleAverage(self)), -0.75)
          assert.equal(await cache.aggregate(A.longSum(self)), -1n)
          assert.deepEqual(await cache.aggregate(A.groupBy(self, A.doubleMax(self))),
            new Map([[-2.5, oldDoubleMax ? Number.MIN_VALUE : -2.5], [new pof.Float32(1), 1]]))
          await cache.setAll(new Map([['a', -2.5], ['b', -1.0]]))
          assert.equal(await cache.aggregate(A.doubleMax(self)), oldDoubleMax ? Number.MIN_VALUE : -1)
          await cache.clear()
          await cache.set('zero', new pof.Float64(0))
          assert.equal(await cache.aggregate(A.doubleMax(self)), oldDoubleMax ? Number.MIN_VALUE : 0)
          console.log('NUMERIC_DOUBLE_MAX', cacheProtocol, storage, oldDoubleMax ? 'known-positive-minimum' : 'correct')
        }
        await cache.clear()
        await cache.set('reuse', 42)
        assert.equal(await cache.get('reuse'), 42)
        console.log('NUMERIC_LIVE', cacheProtocol, format, storage)
      } finally { await session.close() }
    })
  })
}
