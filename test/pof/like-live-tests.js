/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { it } = require('mocha')
const { Session, filter, Filters, Extractors } = require('../../lib')

// Same eight predicates as oracle/coherence-py-client#387.
const self = Extractors.identity()
const values = ['0', '012', '0A', '0a', '0%', '0_', '%', '_', 'A_0', 'a%1', 'Abc']
const cases = [
  [Filters.like(self, '0%'), values.slice(0, 6)],
  [new filter.LikeFilter(self, '0_'), ['0A', '0a', '0%', '0_']],
  [Filters.like(self, '0%', '0'), ['%']],
  [new filter.LikeFilter(self, '0_', '0'), ['_']],
  [Filters.like(self, '0a'), ['0a']],
  [Filters.like(self, '0a', undefined, true), ['0a', '0A']],
  [Filters.like(self, 'a!_%', '!', true), ['A_0']],
  [Filters.like(self, 'a£%%', '£'), ['a%1']]
]

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    it(format + ' LIKE defaults and explicit escapes on ' + storage + ' storage', async function () {
      this.timeout(15000)
      const session = new Session({ format })
      try {
        const cache = session.getCache(storage + '-js-like-' + randomUUID())
        await cache.setAll(new Map(values.map(value => [value, value])))
        for (const [predicate, expected] of cases) {
          const keys = await Array.fromAsync(cache.streamKeys(predicate))
          assert.equal(keys.length, expected.length, JSON.stringify(predicate))
          assert.deepEqual(new Set(keys), new Set(expected), JSON.stringify(predicate))
        }
      } finally {
        await session.close()
      }
    })
  }
}
