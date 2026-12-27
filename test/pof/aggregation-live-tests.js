/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { describe, it, beforeEach, afterEach } = require('mocha')
const Decimal = require('decimal.js')
const { Aggregators: A, Extractors, Filters, Session } = require('../../lib')
const { Account, accountType } = require('./account')
const self = Extractors.identity()

function decimal (result, expected) {
  assert.ok(Decimal.isDecimal(result))
  assert.ok(result.eq(expected), result.toString())
}

for (const storage of ['pof', 'java']) {
  describe('POF aggregations on ' + storage + ' storage', function () {
    this.timeout(15000)
    let session, cache
    beforeEach(() => {
      session = new Session({ format: 'pof', pofTypes: [accountType] })
      cache = session.getCache(storage + '-js-aggregate-' + randomUUID())
    })
    afterEach(async () => { await session.close() })

    it('distinguishes empty aggregates and retains null keys and values', async () => {
      for (const build of [A.min, A.max, A.sum, A.average]) assert.equal(await cache.aggregate(build(self)), null)
      assert.deepEqual(await cache.aggregate(A.distinct(self)), [])
      assert.deepEqual(await cache.aggregate(A.reduce(self)), new Map())
      assert.deepEqual(await cache.aggregate(A.top(2)), [])
      assert.deepEqual(await cache.aggregate(A.groupBy(self, A.count())), new Map())
      assert.deepEqual(await cache.aggregate(A.count().andThen(A.sum(self))), [0, null])
      await cache.set('null', null)
      assert.deepEqual(await cache.aggregate(A.groupBy(self, A.count())), new Map([[null, 1]]))
      assert.deepEqual(await cache.aggregate(A.reduce(self)), new Map([['null', null]]))
      assert.deepEqual(await cache.aggregate(A.distinct(self)), [])
      assert.equal(await cache.aggregate(A.sum(self)), null)
    })

    it('uses typed key, filter and whole-cache scopes', async () => {
      const rows = new Map([['a', 1n], ['b', 2n], ['c', 2n]])
      await cache.setAll(rows)
      assert.equal(await cache.aggregate(A.min(self)), 1n)
      assert.equal(await cache.aggregate(A.max(self)), 2n)
      decimal(await cache.aggregate(['a', 'b'], A.sum(self)), 3)
      decimal(await cache.aggregate(A.average(self)), '1.66666667')
      assert.deepEqual(new Set(await cache.aggregate(A.distinct(self))), new Set(rows.values()))
      assert.deepEqual(await cache.aggregate(A.top(2)), [2n, 2n])
      assert.deepEqual(await cache.aggregate(A.reduce(self)), rows)
      const grouped = A.groupBy(self, A.count(), Filters.greater(self, 1))
      assert.deepEqual(await cache.aggregate(grouped), new Map([[2n, 2]]))
      decimal(await cache.aggregate(Filters.greater(self, 1n), A.priority(A.sum(self))), 4)
      const [count, sum] = await cache.aggregate(A.count().andThen(A.sum(self)))
      assert.equal(count, 3)
      decimal(sum, 5)
    })

    it('ranks portable values and preserves typed reduction keys and grouped results', async () => {
      const ada = new Account('Ada', 42n, 'EUR')
      const bob = new Account('Bob', 10n, 'EUR')
      await cache.setAll(new Map([[1, ada], [1n, bob]]))
      assert.deepEqual(await cache.aggregate(A.reduce('owner')), new Map([[1, 'Ada'], [1n, 'Bob']]))
      assert.deepEqual(await cache.aggregate(A.top(1).orderBy('balance').ascending()), [bob])
      assert.deepEqual(await cache.aggregate(A.top(1).orderBy('balance').descending()), [ada])
      assert.deepEqual(await cache.aggregate(A.top(2).extract('balance')), [42n, 10n])
      const grouped = await cache.aggregate(A.groupBy('currency', A.count().andThen(A.sum('balance'))))
      const [count, sum] = grouped.get('EUR')
      assert.equal(count, 2)
      decimal(sum, 52)
    })

    it('preserves exact Long extrema and the Java BigDecimalSum widening result', async () => {
      const large = 2n ** 60n
      await cache.setAll(new Map([['a', large + 1n], ['b', large]]))
      assert.equal(await cache.aggregate(A.max(self)), large + 1n)
      // Java BigDecimalSum converts Long operands via doubleValue().
      decimal(await cache.aggregate(A.sum(self)), (large * 2n).toString())
    })
  })
}
