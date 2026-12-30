/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { it } = require('mocha')
const Decimal = require('decimal.js')
const { Session, Aggregators: A, Extractors: E, Filters } = require('../../lib')
const self = E.identity()
const pairs = result => result instanceof Map ? [...result] : (Array.isArray(result) ? result : result.entries).map(({ key, value }) => [key,value])

for (const cacheProtocol of ['v0','v1']) for (const format of ['json','pof']) for (const storage of ['pof','java']) {
  it(`retains aggregate values on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(25000)
    const writer = new Session({ cacheProtocol, format: 'pof' })
    const reader = new Session({ cacheProtocol, format })
    const name = `${storage}-aggregate-values-${randomUUID()}`
    const source = writer.getCache(name)
    const cache = reader.getCache(name)
    try {
      const low = 9007199254740992n, high = low + 1n
      await source.set('a', low)
      await source.set('b', high)
      assert.deepEqual(new Set(await cache.aggregate(A.distinct(self))), new Set([low, high]))
      assert.equal(await cache.aggregate(A.max(self)), high)
      assert.equal(await cache.aggregate(['a'], A.priority(A.min(self))), low)
      assert.deepEqual(await cache.aggregate(A.min(self).andThen(A.max(self))), [low, high])
      assert.deepEqual(new Map(pairs(await cache.aggregate(A.groupBy(self, A.count())))), new Map([[low,1],[high,1]]))
      assert.deepEqual(new Map(pairs(await cache.aggregate(A.reduce(self)))), new Map([['a',low],['b',high]]))
      if (process.env.CE_CONTINUOUS === 'true') {
        const maintained = cache.continuousAggregation(Filters.always(), A.max(self))
        await maintained.register()
        try { assert.equal(await maintained.query(), high) }
        finally { await maintained.remove() }
      }
      // Existing ordinary JSON reads still decode bare longs as Number.
      assert.equal(await cache.get('b'), format === 'json' ? Number(high) : high)
      await source.clear()
      await source.set('a', 2)
      await source.set('b', 3)
      await source.set('n', null)
      const sum = await cache.aggregate(A.sum(self))
      assert.ok(Decimal.isDecimal(sum) && sum.eq(5))
      const groups = new Map(pairs(await cache.aggregate(A.groupBy(self, A.priority(A.sum(self))))))
      assert.equal(groups.size, 3)
      assert.equal(groups.get(null), null)
      for (const n of [2,3]) assert.ok(Decimal.isDecimal(groups.get(n)) && groups.get(n).eq(n))
      const nested = await cache.aggregate(A.count().andThen(A.groupBy(self, A.count().andThen(A.min(self)))))
      assert.equal(nested[0], 3)
      assert.deepEqual(new Map(pairs(nested[1])), new Map([[2,[1,2]],[3,[1,3]],[null,[1,null]]]))
      const reductions = new Map(pairs(await cache.aggregate(A.priority(A.reduce(self)))))
      assert.deepEqual(reductions, new Map([['a',2],['b',3],['n',null]]))
      assert.deepEqual(await cache.aggregate(Filters.never(), A.count().andThen(A.min(self))), [0,null])
      await source.clear()
      assert.equal(await cache.aggregate(A.min(self)), null)
      assert.deepEqual(await cache.aggregate(A.count().andThen(A.min(self))), [0,null])
      // Empty JSON Reduce is the separate Java NullMap publication gate.
      await cache.set('reuse', 42)
      assert.equal(await cache.get('reuse'), 42)
      console.log('AGGREGATE_VALUES_LIVE', cacheProtocol, format, storage)
    } finally { await reader.close(); await writer.close() }
  })
}
