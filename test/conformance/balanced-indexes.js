/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */


const assert = require('node:assert/strict')
const { Extractors, Filters, SafeComparator } = require('../../lib')
const { Account } = require('../pof/account')
const { observe } = require('../query-recorder')

// Five keys on each primary owner. Keep the same three matches per member
// for all predicates, then change one non-match on each member in turn.
const threshold = 2 ** 32
const owners = ['Ada', 'Bob', 'Carl', 'Drew', 'Carl']
const accounts = owners.map((owner, i) => new Account(owner, BigInt(i < 2 ? threshold - 1 : threshold), 'EUR'))
const updated = new Account('Zoe', BigInt(threshold), 'EUR')

async function verify (cache, observer, groups, field, order) {
  const extractor = field ? Extractors.extract(field) : Extractors.identity()
  const predicate = field === 'balance'
    ? Filters.equal(extractor, BigInt(threshold))
    : Filters.greater(extractor, field ? 'Bob' : 2)
  const json = field === 'balance' ? Filters.equal(extractor, threshold) : predicate
  const values = field ? accounts : [1, 2, 3, 4, 3]
  await cache.setAll(new Map(groups.flatMap(keys => keys.map((key, i) => [key, values[i]]))))
  const expected = groups.flatMap(keys => keys.slice(2))

  async function check (mode) {
    const cost = await observe(observer, json, field, mode, 10, { cache, predicate })
    assert.deepEqual(cost, mode === 'none'
      ? { retained: 10, scanned: 10, scanMatches: expected.length }
      : { retained: expected.length, scanned: 0, scanMatches: 0 })
    const actual = await Array.fromAsync(cache.streamKeys(predicate))
    assert.deepEqual(actual.sort(), expected.sort())
  }

  await check('none')
  const ordered = order !== 'unordered'
  const mode = ordered ? 'ordered' : 'unordered'
  await cache.addIndex(extractor, ordered, order === 'safe' ? new SafeComparator() : undefined)
  try {
    await check(mode)
    for (const [key] of groups) {
      await cache.set(key, field ? updated : 5)
      expected.push(key)
      await check(mode)
    }
  } finally {
    await cache.removeIndex(extractor)
  }
  await check('none')
}

module.exports = async function balancedIndexes (pof, observer, groups) {
  const names = []
  for (const [store, keys] of Object.entries(groups)) {
    assert.deepEqual(keys.map(list => list.length), [5, 5])
    assert.equal(new Set(keys.flat()).size, 10)
    for (const field of [null, 'owner', 'balance']) {
      const orders = ['natural', 'safe']
      if (field === 'balance') orders.push('unordered')
      for (const order of orders) {
        const name = [store, 'balanced', field || 'identity', order].join('-')
        const cache = pof.getCache(name)
        const json = observer.getCache(name)
        try {
          await verify(cache, json, keys, field, order)
          names.push(name)
        } finally {
          await Promise.all([cache.release(), json.release()])
        }
      }
    }
  }
  return names
}
