/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { afterEach, beforeEach, describe, it } = require('mocha')
const { Session, filter, Filters, Extractors } = require('../../lib')

const identity = Extractors.identity()
const builders = [Filters.between, (...args) => new filter.BetweenFilter(...args)]

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    describe(format + ' range boundaries on ' + storage + ' storage', function () {
      this.timeout(15000)
      let session, cache

      beforeEach(() => {
        session = new Session({ format })
        cache = session.getCache(storage + '-js-between-' + randomUUID())
      })

      afterEach(async () => { await session.close() })

      async function check (predicate, expected) {
        const keys = await Array.fromAsync(cache.streamKeys(predicate))
        assert.deepEqual(keys.sort((a, b) => a.localeCompare(b)), expected)
      }

      it('checks both builders on closed, open, half-open and single-point ranges', async () => {
        await cache.setAll(new Map([0, 1, 2, 3, 4].map(i => [String(i), i])))
        for (const between of builders) {
          await check(between(identity, 1, 3), ['1', '2', '3'])
          await check(between(identity, 1, 3, false, false), ['2'])
          await check(between(identity, 1, 3, false), ['2', '3'])
          await check(between(identity, 1, 3, undefined, false), ['1', '2'])
          await check(between(identity, 1, 1), ['1'])
        }
      })

      if (format === 'pof') {
        it('distinguishes adjacent Long bounds beyond safe integer precision', async () => {
          const low = 9007199254740993n
          await cache.setAll(new Map([['a', low - 1n], ['b', low], ['c', low + 1n]]))
          for (const between of builders) {
            await check(between(identity, low, low), ['b'])
            await check(between(identity, low, low + 1n, false), ['c'])
          }
        })
      }
    })
  }
}
