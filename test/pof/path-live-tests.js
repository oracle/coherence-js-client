/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { afterEach, beforeEach, describe, it } = require('mocha')
const { Session, Extractors, extractor, Filters, Processors, Aggregators } = require('../../lib')
const { Account, accountType } = require('./account')
const { CompositeKey, keyType } = require('./portable')

const field = Extractors.pof
const extract = Processors.extract
const update = (path, value) => Processors.update(new extractor.PofUpdater(path), value)
const balance = field(1, 'Long')

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    describe(format + ' key and path controls on ' + storage + ' storage', function () {
      this.timeout(15000)
      let session, cache

      beforeEach(() => {
        session = new Session({ format, pofTypes: [accountType, keyType] })
        cache = session.getCache(storage + '-js-paths-' + randomUUID())
      })

      afterEach(async () => { await session.close() })

      it('projects and filters keys independently of entry values', async () => {
        await cache.setAll(new Map([['one', 'two'], ['two', 'one']]))
        assert.equal(await cache.invoke('one', extract(Extractors.key())), 'one')
        assert.equal(await cache.invoke('one', extract(Extractors.key('length()'))), 3)
        assert.deepEqual([...await cache.keys(Filters.equal(Extractors.key(), 'one'))], ['one'])
      })

      if (format === 'json') return
      if (storage === 'java') {
        it('reports a non-POF storage error and leaves the session and value intact', async () => {
          const value = new Account('Ada', 42n, 'EUR')
          await cache.set('a', value)
          await assert.rejects(cache.invoke('a', extract(balance)), { code: 13 })
          await assert.rejects(cache.invoke('a', update(1, 43n)), { code: 13 })
          assert.deepEqual(await cache.get('a'), value)
          assert.equal(await cache.invoke('a', extract('balance')), 42n)
        })
        return
      }

      it('uses binary key and value paths for projections, indexes, filters and aggregates', async () => {
        const key = new CompositeKey('west', 9007199254740993n)
        const id = Extractors.key(field(1, 'Long'))
        const owner = field(0, 'String')
        await cache.set(key, new Account('Ada', 42n, 'EUR'))
        await cache.set(new CompositeKey('east', 7n), new Account('Ben', 13n, 'USD'))
        assert.equal(await cache.invoke(key, extract(Extractors.key('tenant'))), 'west')
        const projection = Extractors.multi([id, owner, balance])
        assert.deepEqual(await cache.invoke(key, extract(projection)), [key.id, 'Ada', 42n])
        assert.deepEqual([...await cache.keys(Filters.equal(id, key.id))], [key])
        await cache.addIndex(balance, true)
        try {
          const rich = Filters.greater(balance, 41n)
          assert.deepEqual([...await cache.keys(rich)], [key])
          assert.equal(await cache.aggregate(rich, Aggregators.max(balance)), 42n)
          assert.equal(await cache.invoke(key, update(1, 30n)), true)
          assert.deepEqual([...await cache.keys(rich)], [])
        } finally {
          await cache.removeIndex(balance)
        }
      })

      it('navigates a nested list and preserves the requested width of a compact value', async () => {
        const account = n => new Account('Ada', n, 'EUR')
        await cache.set('list', [account(1n), account(2n)])
        assert.equal(await cache.invoke('list', extract(field([0, 1], 'Long'))), 1n)
        assert.equal(await cache.invoke('list', extract(field([0, 1], 'Integer'))), 1)
        assert.equal(await cache.invoke('list', extract(field([0, 1]))), 1)
        const near = await cache.encoded().near()
        try {
          await near.get('list')
          assert.equal(await cache.invoke('list', update([0, 1], 43n)), true)
          assert.equal(near.stats.residentEntries, 0)
          assert.deepEqual(await cache.get('list'), [account(43n), account(2n)])
          assert.deepEqual((await near.get('list')).toBuffer(), (await cache.encoded().get('list')).toBuffer())
        } finally {
          await near.close()
        }
      })

      it('distinguishes a missing entry, a missing primitive property and explicit null', async () => {
        await cache.set('a', new Account('Ada', 42n, 'EUR'))
        assert.equal(await cache.invoke('missing', extract(balance)), null)
        assert.equal(await cache.invoke('a', extract(field(7))), null)
        assert.equal(await cache.invoke('a', extract(field(7, 'Integer'))), 0)
        assert.equal(await cache.invoke('a', update(0, null)), true)
        assert.equal(await cache.invoke('a', extract(field(0, 'String'))), null)
        assert.deepEqual(await cache.get('a'), new Account(null, 42n, 'EUR'))
      })
    })
  }
}
