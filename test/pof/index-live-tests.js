/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { afterEach, beforeEach, describe, it } = require('mocha')
const { Extractors, Filters, SafeComparator, Session } = require('../../lib')
const checkIndex = require('../query-recorder')
const { Account, accountType } = require('./account')

async function exerciseIndex (cache, recorder, account, comparator) {
  const owner = Extractors.extract('owner')
  const predicate = Filters.greater(owner, 'Bob')
  const owners = ['Ada', 'Bob', 'Carl', 'Drew', 'Carl']
  await cache.setAll(new Map(owners.map((value, key) => [String(key), account(value)])))

  async function verify (mode, keys) {
    await checkIndex(recorder, predicate, 'owner', mode, owners.length, keys.length)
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

      for (const handle of ['getMap', 'getCache']) {
        for (const order of ['natural', 'SafeComparator']) {
          it(handle + ' uses and removes an ordered index with ' + order, async () => {
            const name = storage + '-js-index-' + randomUUID()
            const cache = session[handle](name)
            // QueryRecorder results require JSON. The original handle performs
            // all mutations, index operations and matching-key queries.
            const recorder = session.getCache(name, 'json')
            await exerciseIndex(cache, recorder, account, order === 'natural' ? undefined : new SafeComparator())
          })
        }
      }
    })
  }
}
