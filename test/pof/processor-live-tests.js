/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { describe, it, beforeEach, afterEach } = require('mocha')
const { Session, Extractors, Filters: F, Processors: P, processor, PofFrame } = require('../../lib')
const { PofSerializer } = require('../../lib/pof')
const { Item, itemType } = require('./item')

for (const storage of ['pof', 'java']) {
  describe('POF processors on ' + storage + ' storage', function () {
    this.timeout(15000)
    let session, cache
    beforeEach(() => {
      session = new Session({ format: 'pof', pofTypes: [itemType] })
      cache = session.getCache(storage + '-js-processors-' + randomUUID())
    })
    afterEach(async () => { await session.close() })

    it('distinguishes omitted and null results and preserves Integer and Long keys', async () => {
      await cache.setAll(new Map([[1, 7], [1n, 9]]))
      assert.equal(await cache.invoke(1, P.nop()), true)
      assert.equal(await cache.invoke(1, P.touch()), null)
      assert.equal(await cache.invoke(1, P.preload()), null)
      assert.equal(await cache.invoke(1, P.extract().when(F.never())), null)
      assert.equal(await cache.invoke(1, P.conditionalPut(F.never(), 1, true)), 7)
      assert.equal(await cache.invoke(1, P.conditionalRemove(F.never(), true)), 7)
      assert.equal(await cache.invoke(1, P.conditionalRemove(F.never(), false)), null)
      const bulk = async p => new Map(await cache.invokeAll([1, 1n], p))
      assert.deepEqual(await bulk(P.touch()), new Map([[1, null], [1n, null]]))
      assert.deepEqual(await bulk(P.preload()), new Map())
      assert.deepEqual(await bulk(P.nop()), new Map([[1, true], [1n, true]]))
      assert.deepEqual(await bulk(P.extract().when(F.never())), new Map())
      const selected = await cache.invokeAll(F.greater(Extractors.identity(), 7), P.conditionalRemove(F.never(), true))
      assert.deepEqual(new Map(selected), new Map([[1n, 9]]))
      const changes = new Map([[1, 2], [1n, 5]])
      assert.deepEqual(await bulk(P.conditionalPutAll(F.always(), changes)), new Map())
      assert.deepEqual(new Map(await cache.getAll([1, 1n])), changes)
      assert.deepEqual(await bulk(P.increment(null, 1).andThen(P.extract())), new Map([[1, [3, 3]], [1n, [6, 6]]]))
      assert.equal(await cache.invoke(1, P.conditionalRemove(F.always(), true)), null)
      assert.equal(await cache.has(1), false)
    })

    it('invalidates resident values across numeric and composite processors', async () => {
      await cache.set(1, 7)
      const near = await cache.near({ maxEntries: 2 })
      try {
        assert.equal(await near.get(1), 7)
        const before = near.stats.invalidations
        assert.equal(await cache.invoke(1, P.increment(null, 2, true)), 7)
        assert.ok(near.stats.invalidations > before)
        assert.equal(await near.get(1), 9)
        assert.equal(await cache.invoke(1, P.multiply(null, 2)), 18)
      await cache.set(1n, 9007199254740993n)
      assert.equal(await cache.invoke(1n, P.increment(null, 1n)), 9007199254740994n)
      assert.equal(await cache.invoke(1n, P.multiply(null, 2n, true)), 9007199254740994n)
      assert.equal(await cache.get(1n), 18014398509481988n)
        assert.equal(await near.get(1), 18)
        const change = P.extract().andThen(P.conditionalPut(F.always(), 6, false)).andThen(P.extract())
        assert.deepEqual(await cache.invoke(1, change), [18, null, 6])
        assert.equal(await near.get(1), 6)
      } finally {
        await near.close()
      }
    })

    it('updates nested properties on a Java map', async () => {
      const wire = new PofSerializer()
      const map = entries => ({ type: 'Map', value: entries.map(([k, v]) => [{ type: 'String', value: k }, v]) })
      const score = value => ['score', { type: 'Integer', value }]
      const data = map([score(7), ['nested', map([score(10)])]])
      await cache.encoded().set('map', new PofFrame(wire.serialize(data)))
      assert.equal(await cache.invoke('map', P.update('score', 0)), true)
      assert.equal(await cache.invoke('map', P.increment('score', 2)), 2)
      assert.equal(await cache.invoke('map', P.multiply('score', 3, true)), 2)
      assert.equal(await cache.invoke('map', P.update('nested.score', 12)), true)
      const check = P.extract(Extractors.multi('score,nested.score'))
      assert.deepEqual(await cache.invoke('map', check), [6, 12])
    })

    if (storage === 'pof') {
      it('detects Versionable conflicts and keeps independent bulk successes', async () => {
        assert.equal(await cache.invoke('x', P.versionedPut(new Item(7, 1), true, true)), null)
        assert.deepEqual(await cache.get('x'), new Item(7, 2))
        assert.deepEqual(await cache.invoke('x', P.versionedPut(new Item(9, 1), false, true)), new Item(7, 2))
        assert.equal(await cache.invoke('x', P.increment(new processor.PropertyManipulator('Score'), 1)), 8)
        const changes = new Map([['x', new Item(1, 1)], ['y', new Item(2, 0)]])
        const conflicts = await cache.invokeAll(['x', 'y'], P.versionedPutAll(changes, true, true))
        assert.deepEqual(new Map(conflicts), new Map([['x', new Item(8, 2)]]))
        assert.deepEqual(await cache.get('x'), new Item(8, 2))
        assert.deepEqual(await cache.get('y'), new Item(2, 1))
      })
    }
  })
}
