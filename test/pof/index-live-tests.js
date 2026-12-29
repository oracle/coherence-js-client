/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { afterEach, beforeEach, describe, it } = require('mocha')
const { aggregator, Aggregators, Extractors, Filters, SafeComparator, Session } = require('../../lib')
const checkIndex = require('../query-recorder')
const { comparePlans, exactObserver } = require('./compare-plans')
const { Account, accountType } = require('./account')

async function exerciseIndex (cache, recorder, account, comparator) {
  const owner = Extractors.extract('owner')
  const predicate = Filters.greater(owner, 'Bob')
  const owners = ['Ada', 'Bob', 'Carl', 'Drew', 'Carl']
  await cache.setAll(new Map(owners.map((value, key) => [String(key), account(value)])))

  async function verify (mode, keys) {
    const native = cache.getRequestFactory().serializer.format === 'pof' ? { cache, predicate } : undefined
    await checkIndex(recorder, predicate, 'owner', mode, owners.length, keys.length, native)
    const actual = await Array.fromAsync(cache.streamKeys(predicate))
    assert.deepEqual(actual.sort((a, b) => a.localeCompare(b)), keys)
  }

  await verify('none', ['2', '3', '4'])
  // The comparator receives the extracted owner string.
  await cache.addIndex(owner, true, comparator)
  try {
    await verify('ordered', ['2', '3', '4'])
    await cache.set('0', account('Zoe'))
    await verify('ordered', ['0', '2', '3', '4'])
  } finally {
    await cache.removeIndex(Extractors.extract('owner'))
  }
  await verify('none', ['0', '2', '3', '4'])
}

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    describe(format + ' ordered indexes on ' + storage + ' storage', function () {
      this.timeout(15000)
      let session

      beforeEach(() => { session = new Session({ format, pofTypes: [accountType] }) })
      afterEach(async () => { await session.close() })

      function account (owner) {
        return format === 'json'
          ? { '@class': 'account', owner, balance: 7, currency: 'EUR' }
          : new Account(owner, 7n, 'EUR')
      }

      if (format === 'pof') {
        it('records whole-cache and nested POF plans alongside JSON', async () => {
          const name = storage + '-js-recorder-' + randomUUID()
          const cache = session.getCache(name)
          const observer = exactObserver(session.getCache(name, 'json'))
          await cache.setAll(new Map([['a', 1], ['b', 2], ['c', 3]]))
          const value = Extractors.identity()
          const predicate = Filters.greater(value, 1).and(Filters.less(value, 3))
          for (const mode of [aggregator.RecordType.EXPLAIN, aggregator.RecordType.TRACE]) {
            const agent = Aggregators.record(mode)
            comparePlans(await cache.aggregate(agent), await observer.aggregate(agent))
            const plan = await cache.aggregate(predicate, agent)
            comparePlans(plan, await observer.aggregate(predicate, agent))
            assert.equal(plan.results[0].steps[0].subSteps.length, 2)
          }
          assert.deepEqual(await Array.fromAsync(cache.streamKeys(predicate)), ['b'])
        })
      }

      for (const handle of ['getMap', 'getCache']) {
        for (const order of ['natural', 'SafeComparator']) {
          it(handle + ' uses and removes an ordered index with ' + order, async () => {
            const name = storage + '-js-index-' + randomUUID()
            const cache = session[handle](name)
            // Compare each native POF plan with an independent JSON request.
            const recorder = session.getCache(name, 'json')
            await exerciseIndex(cache, recorder, account, order === 'natural' ? undefined : new SafeComparator())
          })
        }
      }
    })
  }
}
