/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { it } = require('mocha')
const { Session, Aggregators: A, Extractors: E, Filters: F } = require('../../lib')
const self = E.identity()
const pairs = value => value instanceof Map ? [...value] :
  (Array.isArray(value) ? value : value.entries).map(({ key, value }) => [key, value])

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`keeps reducer scopes independent on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(25000)
    const session = new Session({ cacheProtocol, format })
    const cache = session.getCache(storage + '-aggregate-integrity-' + randomUUID())
    const wide = 9007199254740993n
    const keys = ['first', 'second', 'nil']
    const expected = new Map([['first', 7], ['second', 7], ['nil', null]])
    try {
      for (const [k, v] of expected) await cache.set(k, v)
      await cache.set('outside', 42)
      const reducer = A.reduce(self)
      const wrapped = A.priority(reducer.andThen(reducer))
      let calls = 0
      const custom = control => format === 'json' ? { toJSON () { calls++; return control } } : control
      const result = await cache.aggregate(keys, custom(wrapped))
      assert.equal(result.length, 2)
      for (const child of result) assert.deepEqual(new Map(pairs(child)), expected)
      const grouped = A.groupBy(self, A.priority(reducer))
      const selected = F.always().forKeys(new Set(keys))
      const groups = new Map(pairs(await cache.aggregate(selected, custom(grouped))))
      assert.equal(groups.size, 2)
      assert.deepEqual(new Map(pairs(groups.get(7))), new Map([['first', 7], ['second', 7]]))
      assert.deepEqual(pairs(groups.get(null)), [['nil', null]])
      await cache.set('large', wide)
      const projection = await cache.aggregate(['large'], custom(reducer))
      assert.deepEqual(pairs(projection), [['large', wide]])
      assert.equal(calls, format === 'json' ? 3 : 0)
      assert.equal(await cache.aggregate(A.count()), 5)
      assert.equal(await cache.get('outside'), 42)
      console.log('AGGREGATE_INTEGRITY', cacheProtocol, format, storage, calls)
    } finally { await session.close() }
  })
}
