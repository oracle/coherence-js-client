/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { it } = require('mocha')
const { Session, Extractors, Filters, Aggregators: A, ContinuousAggregationUnsupportedError } = require('../../lib')
const { RequestError } = require('../../lib/v1/transport')

const self = Extractors.identity()
const predicate = () => Filters.greater(self, 10)

async function verify (cache, agent) {
  const definition = cache.continuousAggregation(predicate(), agent)
  await definition.register()
  try {
    const expected = await cache.aggregate(predicate(), agent)
    const result = await definition.query()
    if (Array.isArray(expected)) {
      assert.equal(result.length, expected.length)
      assert.deepEqual(new Set(result), new Set(expected))
    } else assert.deepEqual(result, expected)
  } finally {
    await definition.remove()
  }
}

async function lifecycle (cache, peer) {
  const filter = predicate()
  const count = cache.continuousAggregation(filter, A.count())
  const shared = peer.continuousAggregation(predicate(), A.count())
  const maximum = cache.continuousAggregation(predicate(), A.max(self))
  filter.value = 1000
  await count.register()
  await maximum.register()
  async function compare (n, high) {
    assert.equal(await cache.aggregate(predicate(), A.count()), n)
    assert.equal(await shared.query(), n)
    assert.equal(await maximum.query(), high)
  }
  await compare(1, 12)
  await peer.set('b', 19)
  await compare(2, 19)
  await peer.set('b', 1)
  await compare(1, 12)
  await peer.delete('a')
  await compare(0, null)
  await peer.set('a', 14)
  await compare(1, 14)
  await count.remove()
  await assert.rejects(shared.query(), RequestError)
  assert.equal(await maximum.query(), 14)
  await maximum.remove()
  await peer.set('b', 11)
  for (const build of [A.min, A.sum, A.average, A.distinct]) await verify(cache, build(self))
  // The registration belongs to the cluster. A different client can manage
  // the same definition even after the original handle has been released.
  await shared.register()
  await peer.release()
  await assert.rejects(shared.query(), /released/)
  assert.equal(await count.query(), 2)
  await count.remove()
}

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    it('checks continuous aggregation on ' + format + ' to ' + storage, async function () {
      this.timeout(30000)
      const session = new Session({ format })
      const other = new Session()
      const name = storage + '-continuous-' + randomUUID()
      const cache = session.getCache(name)
      const peer = other.getMap(name, format)
      try {
        await cache.set('a', 12)
        await cache.set('b', 5)
        if (process.env.CE_CONTINUOUS === 'true') {
          await lifecycle(cache, peer)
        } else {
          assert.equal(process.env.CE_CONTINUOUS, 'false')
          const count = cache.continuousAggregation(predicate(), A.count())
          await assert.rejects(count.register(), ContinuousAggregationUnsupportedError)
          assert.equal(await peer.get('a'), 12)
        }
        assert.equal(await cache.size, 2)
        await cache.destroy()
      } finally {
        await Promise.all([session.close(), other.close()])
      }
    })
  }
}
