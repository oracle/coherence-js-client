/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Opt in with the same isolated conversion fixture as live-tests.js.
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { describe, it, beforeEach, afterEach } = require('mocha')
const { Session, Filters, Extractors, Processors, Aggregators, SafeComparator } = require('../../lib')
const { Account, accountType } = require('./account')

const identity = Extractors.identity()
const gt10 = Filters.greater(identity, 10)
const count = Aggregators.count()

for (const storage of ['pof', 'java']) {
  describe('Native POF controls over gRPC v0 with ' + storage + ' storage', function () {
    this.timeout(15000)
    let session, cache

    beforeEach(() => {
      session = new Session({ format: 'pof', pofTypes: [accountType] })
      cache = session.getCache(storage + '-js-controls-' + randomUUID())
    })

    afterEach(async () => { await session.close() })

    it('filters entries and keys, sorts values and aggregates indexed Integers', async () => {
      await cache.setAll(new Map([['a', 25], ['b', 10], ['c', 11], ['d', 19], ['e', 5], ['f', 20]]))
      const order = new SafeComparator()
      await cache.addIndex(identity, true, order)
      try {
        const between = Filters.between(identity, 10, 20, false, false)
        assert.deepEqual(new Set(await cache.keys(between)), new Set(['c', 'd']))
        const selected = gt10.forKeys(new Set(['a', 'b', 'c']))
        const entries = await cache.entries(selected)
        assert.deepEqual(new Map([...entries].map(e => [e.key, e.value])), new Map([['a', 25], ['c', 11]]))
        assert.deepEqual([...await cache.values(gt10, order)], [11, 19, 20, 25])
        assert.deepEqual([...await cache.entries(gt10, order)].map(e => e.key), ['c', 'd', 'f', 'a'])
        assert.equal(await cache.aggregate(count), 6)
        assert.equal(await cache.aggregate(['a', 'b'], count), 2)
        assert.equal(await cache.aggregate(gt10.and(Filters.less(identity, 20)), count), 2)
        assert.equal(await cache.aggregate(Filters.in(identity, new Set([5, 19, 25])), count), 3)
        assert.equal(await cache.aggregate(Filters.never(), count), 0)
        assert.equal(await cache.invoke('b', Processors.extract()), 10)
        const results = await cache.invokeAll(between, Processors.extract())
        assert.deepEqual(new Map(results), new Map([['c', 11], ['d', 19]]))
      } finally {
        await cache.removeIndex(identity)
      }
    })

    it('executes comparison and composite filters on the server', async () => {
      await cache.setAll(new Map([['a', 5], ['b', 10], ['c', 15]]))
      const lt = Filters.less(identity, 10)
      const eq = Filters.equal(identity, 10)
      for (const [predicate, expected] of [
        [Filters.always(), 3], [Filters.present(), 3], [Filters.isNull(identity), 0],
        [Filters.isNotNull(identity), 3], [Filters.notEqual(identity, 10), 2],
        [Filters.lessEqual(identity, 10), 2], [Filters.greaterEqual(identity, 10), 2],
        [Filters.all(gt10, lt), 0], [Filters.any(gt10, lt, eq), 3],
        [gt10.or(lt), 2], [gt10.xor(Filters.always()), 2], [Filters.not(gt10), 2]
      ]) {
        assert.equal(await cache.aggregate(predicate, count), expected, predicate['@class'])
      }
    })

    it('matches filtered portable keys by their complete encoding', async () => {
      const key = () => new Account('Ada', 42n, 'EUR')
      await cache.set(key(), 11)
      const matching = await cache.keys(gt10.forKeys(new Set([key()])))
      assert.equal(await matching.size, 1)
      assert.equal(await matching.has(key()), true)
      assert.equal(await matching.has(new Account('Ada', 43n, 'EUR')), false)
    })

    it('decodes nested filter and extractor results for keys, filters and all entries', async () => {
      await cache.setAll(new Map([
        ['a', new Account('Ada', 0n, 'EUR')],
        ['b', new Account('Grace', 9007199254740993n, 'USD')],
        ['c', new Account('', 1n, 'EUR')]
      ]))
      const names = Extractors.extract('owner').andThen(Extractors.extract('length()'))
      const condition = Filters.all(Filters.greater(names, 2), Filters.not(Filters.equal('balance', 0n)))
      assert.equal(await cache.aggregate(condition, count), 1)
      assert.deepEqual([...await cache.keys(condition)], ['b'])
      const extract = Processors.extract(names)
      const selected = await cache.invokeAll(condition, extract)
      assert.deepEqual([...selected], [['b', 5]])
      const lengths = await cache.invokeAll(extract)
      assert.deepEqual([lengths.get('a'), lengths.get('b'), lengths.get('c')], [3, 5, 0])
      const balances = await cache.invokeAll(['a', 'b'], Processors.extract('balance'))
      assert.equal(balances.get('a'), 0n)
      assert.equal(balances.get('b'), 9007199254740993n)
      assert.equal(await cache.invoke('c', Processors.extract('owner')), '')
    })

    it('indexes and extracts portable properties with boxed Long operands and returns', async () => {
      const ada = new Account('Ada', 42n, 'EUR')
      const grace = new Account('Grace', 9007199254740993n, 'USD')
      await cache.setAll(new Map([['a', ada], ['b', grace]]))
      const balance = Extractors.extract('balance')
      await cache.addIndex(balance, true)
      try {
        const rich = Filters.greater(balance, 42n)
        assert.deepEqual([...await cache.keys(rich)], ['b'])
        assert.equal(await cache.invoke('b', Processors.extract(balance)), grace.balance)
        assert.equal(await cache.invoke('a', Processors.extract('owner')), 'Ada')
        assert.equal(await cache.invoke('a', Processors.extract('owner.length()')), 3)
        assert.equal(await cache.aggregate(Filters.equal('balance', 42n), count), 1)
        const results = await cache.invokeAll(rich, Processors.extract())
        assert.deepEqual(results.get('b'), grace)
      } finally {
        await cache.removeIndex(balance)
      }
    })
  })
}
