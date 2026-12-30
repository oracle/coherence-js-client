/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { describe, it } = require('mocha')
const Decimal = require('decimal.js')
const { Session, Aggregators: A, Extractors: E, Filters, InverseComparator, SafeComparator,
  ExtractorComparator, ChainedComparator, pof } = require('../../lib')
const self = E.identity()
const primitive = ['longSum', 'longMin', 'longMax', 'doubleSum', 'doubleAverage', 'doubleMin', 'doubleMax']
// Test evidence only: this exact old Java class starts at positive Double.MIN_VALUE.
// All other classes must return the correct negative/zero maximum. No client correction.
const oldDoubleMax = process.env.CE_DOUBLE_MAX_CLASS === '9f661802f44e00a690eeca49901399f2244e3ee7e21a38834408d423935a1d50'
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
        if (format === 'json') {
          for (const name of primitive) for (const agent of [A[name](self), A.priority(A[name](self)), A.count().andThen(A[name](self))]) {
            await assert.rejects(cache.aggregate(agent), /require POF/)
          }
          assert.equal(await cache.aggregate(A.count()), 4)
        } else {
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
