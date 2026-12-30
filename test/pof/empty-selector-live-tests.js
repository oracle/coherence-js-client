/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { it } = require('mocha')
const { Session, Aggregators: A, Extractors: E, Filters, Processors: P } = require('../../lib')

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['pof', 'java']) {
  it(`keeps empty selections empty on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(20000)
    const session = new Session({ cacheProtocol, format })
    const observer = new Session({ cacheProtocol: 'v0', format })
    const name = storage + '-empty-selector-' + randomUUID()
    const cache = session.getCache(name)
    const peer = observer.getCache(name)
    try {
      await cache.set('a', 7)
      await cache.set('b', 31)
      const near = await cache.near()
      assert.equal(await near.get('a'), 7)
      assert.equal(await near.get('b'), 31)
      const misses = near.stats.misses
      for (const create of [() => [], () => new Set(), function * () { yield * [] }]) {
        assert.equal((await cache.invokeAll(create(), P.conditionalPut(Filters.always(), 42))).size, 0)
        assert.equal((await cache.invokeAll(create(), P.extract())).size, 0)
        assert.equal(await cache.aggregate(create(), A.count()), 0)
        assert.equal(await cache.aggregate(create(), A.min(E.identity())), null)
        assert.deepEqual(await cache.aggregate(create(), A.count().andThen(A.min(E.identity()))), [0, null])
        assert.equal(await cache.aggregate(create(), A.priority(A.count())), 0)
        assert.equal(await near.get('a'), 7)
        assert.equal(await near.get('b'), 31)
        assert.deepEqual(await Promise.all(['a', 'b'].map(k => peer.get(k))), [7, 31])
      }
      assert.equal(near.stats.misses, misses)
      assert.equal(await cache.aggregate(A.count()), 2)
      assert.equal((await cache.invokeAll(P.extract())).size, 2)
      assert.equal((await cache.invokeAll(Filters.always(), P.extract())).size, 2)
      assert.equal(await cache.aggregate(['a'], A.count()), 1)
      await cache.invokeAll(['b'], P.conditionalPut(Filters.always(), 99))
      assert.deepEqual(await Promise.all(['a', 'b'].map(k => peer.get(k))), [7, 99])
      await near.close()
      console.log('EMPTY_SELECTOR', cacheProtocol, format, storage)
    } finally { await session.close(); await observer.close() }
  })
}
