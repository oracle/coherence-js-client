/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { afterEach, beforeEach, describe, it } = require('mocha')
const { Session, Extractors, Filters, SafeComparator, InverseComparator, ExtractorComparator, ChainedComparator } = require('../../lib')
const { Account, accountType } = require('./account')

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    describe(format + ' query comparators on ' + storage + ' storage', function () {
      this.timeout(15000)
      let session, cache

      beforeEach(() => {
        session = new Session({ format, pofTypes: [accountType] })
        cache = session.getCache(storage + '-js-order-' + randomUUID())
      })

      afterEach(async () => { await session.close() })

      async function ordered (filter, order, expected, project = x => x) {
        const entries = [...await cache.entries(filter, order)]
        assert.deepEqual(entries.map(e => project(e.value)), expected)
        assert.deepEqual([...await cache.values(filter, order)].map(project), expected)
      }

      it('sorts filtered rows in both directions', async () => {
        const self = Extractors.identity()
        await cache.setAll(new Map([['a', 7], ['b', 3], ['c', 5], ['d', 1]]))
        const order = new SafeComparator()
        await cache.addIndex(self, true, order)
        try {
          await ordered(Filters.greater(self, 2), order, [3, 5, 7])
          await ordered(Filters.always(), new InverseComparator(), [7, 5, 3, 1])
        } finally {
          await cache.removeIndex(self)
        }
      })

      it('orders strings by length and breaks ties in reverse natural order', async () => {
        await cache.setAll(new Map([['a', 'aa'], ['b', 'ddd'], ['c', 'b'], ['d', 'cc']]))
        const chain = new ChainedComparator([new ExtractorComparator('length()'), new InverseComparator()])
        await ordered(Filters.always(), chain, ['b', 'cc', 'aa', 'ddd'])
      })

      // Prior to oracle/coherence#228 the proxy can compare serialized bytes.
      if (process.env.CE_SORTED_RESULTS !== 'true') return

      it('orders signed and large values and places nulls explicitly', async () => {
        await cache.setAll(new Map([['a', 300], ['b', -9], ['c', 42], ['d', null]]))
        await ordered(Filters.always(), new SafeComparator(), [null, -9, 42, 300])
        await ordered(Filters.always(), new SafeComparator(false), [-9, 42, 300, null])
      })

      it('compares account properties and keeps all ties without assuming tie order', async () => {
        const rows = [['Zoe', 42], ['Ben', 300], ['Ada', 42], ['Cal', -9], ['Max', 999]]
        await cache.setAll(new Map(rows.map(([name, n]) => [name, format === 'json'
          ? { '@class': 'account', owner: name, balance: n, currency: 'EUR' }
          : new Account(name, BigInt(n), 'EUR')])))
        const balance = new ExtractorComparator(Extractors.extract('balance'))
        const owner = new ExtractorComparator('owner')
        const selected = Filters.notEqual('owner', 'Max')
        await ordered(selected, new SafeComparator(balance), [-9, 42, 42, 300], x => Number(x.balance))
        await ordered(selected, new InverseComparator(balance), [300, 42, 42, -9], x => Number(x.balance))
        const chain = new ChainedComparator([balance, new InverseComparator(owner)])
        await ordered(selected, chain, ['Cal', 'Zoe', 'Ada', 'Ben'], x => x.owner)
      })
    })
  }
}
