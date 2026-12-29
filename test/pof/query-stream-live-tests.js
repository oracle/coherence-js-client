/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { describe, it, beforeEach, afterEach } = require('mocha')
const { Session, Filters, Extractors, SafeComparator, InverseComparator } = require('../../lib')

const alphabetical = (a, b) => a.localeCompare(b)

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    describe(format + ' query streams on ' + storage + ' storage', function () {
      this.timeout(15000)
      let session, cache

      beforeEach(() => {
        session = new Session({ format })
        cache = session.getCache(storage + '-js-stream-' + randomUUID())
      })

      afterEach(async () => { await session.close() })

      it('returns one row per match including identical values and nulls', async () => {
        const data = new Map([['a', 0], ['b', 0], ['c', null], ['d', null], ['e', false], ['f', '']])
        await cache.setAll(data)
        const entries = await Array.fromAsync(cache.streamEntries())
        assert.equal(entries.length, data.size)
        assert.deepEqual(new Map(entries.map(e => [e.key, e.value])), data)
        assert.deepEqual((await Array.fromAsync(cache.streamKeys())).sort(alphabetical), [...data.keys()])
        const values = await Array.fromAsync(cache.streamValues())
        assert.deepEqual(values.map(v => JSON.stringify(v)).sort(alphabetical),
          [...data.values()].map(v => JSON.stringify(v)).sort(alphabetical))
      })

      it('closes ordinary and paged iterators independently and reuses the session', async () => {
        for (const method of ['keys', 'entries', 'values']) {
          assert.deepEqual(await Array.fromAsync(await cache[method]()), [])
        }
        const data = new Map([['a', 'same'], ['b', 'same'], ['c', null]])
        await cache.setAll(data)
        for (const method of ['keys', 'entries', 'values']) {
          const pages = await cache[method]()
          const stream = 'stream' + method[0].toUpperCase() + method.slice(1)
          for (const open of [() => pages.iterator(), () => cache[stream]()]) {
            for (const consume of [false, true]) {
              const rows = open()
              if (consume) assert.equal((await rows.next()).done, false)
              await rows.close()
              await rows.close()
              assert.deepEqual(await Array.fromAsync(rows), [])
              assert.equal(await cache.get('b'), 'same')
            }
            const all = await Array.fromAsync(open())
            assert.equal(all.length, data.size)
            if (method === 'keys') assert.deepEqual(all.sort(alphabetical), [...data.keys()])
            if (method === 'entries') assert.deepEqual(new Map(all.map(e => [e.key, e.value])), data)
            if (method === 'values') assert.deepEqual(all.sort(), [null, 'same', 'same'])
          }
        }
      })

      it('can stop a partial query and issue another on the same cache', async () => {
        const data = new Map(Array.from({ length: 180 }, (_, i) => [String(i), i]))
        await cache.setAll(data)
        const controller = new AbortController()
        const rows = cache.streamValues(undefined, { signal: controller.signal })
        assert.equal((await rows.next()).done, false)
        controller.abort()
        await assert.rejects(rows.next(), { name: 'AbortError' })
        let seen = 0
        for await (const key of cache.streamKeys()) {
          assert.equal(data.has(key), true)
          if (++seen === 2) break
        }
        assert.equal(seen, 2)
        const entries = await Array.fromAsync(cache.streamEntries())
        assert.equal(entries.length, data.size)
        assert.deepEqual(new Map(entries.map(e => [e.key, e.value])), data)
      })

      if (process.env.CE_SORTED_RESULTS !== 'true') return

      it('retains comparator ties and repeated values in both directions', async () => {
        await cache.setAll(new Map([['a', 300], ['b', 7], ['c', 7], ['d', -9], ['e', -20]]))
        const filter = Filters.greater(Extractors.identity(), -10)
        for (const comparator of [new SafeComparator(), new InverseComparator()]) {
          const expected = comparator instanceof SafeComparator ? [-9, 7, 7, 300] : [300, 7, 7, -9]
          const entries = await Array.fromAsync(cache.streamEntries(filter, { comparator }))
          assert.deepEqual(entries.map(e => e.key).sort(alphabetical), ['a', 'b', 'c', 'd'])
          assert.deepEqual(entries.map(e => e.value), expected)
          assert.deepEqual(await Array.fromAsync(cache.streamValues(filter, { comparator })), expected)
        }
      })
    })
  }
}
