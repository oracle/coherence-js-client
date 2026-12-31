/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { it } = require('mocha')
const { Filters: F, Processors: P, PriorityProcessor } = require('../../lib')
const { Item, itemType } = require('./item')
const { withProcessorScenario } = require('./processor-scenario')

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`validates versioned proposals on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(30000)
    await withProcessorScenario({ prefix: 'versioned-values', cacheProtocol, format, storage, observeInitial: false, ...(format === 'pof' ? { pofTypes: [itemType] } : {}) }, async ({ cache, near, observer, before }) => {
      let rejected = 0, positive = 0
      const methods = ['waitForReady', 'invoke', 'invokeAll']
      const originals = methods.map(name => cache.client[name])
      try {
        for (const name of methods) cache.client[name] = assert.fail
        const good = format === 'json' ? { '@version': 1, score: 7 } : new Item(7, 1)
        for (const value of [null, undefined, { toJSON: () => null }, { toJSON: () => undefined }]) {
          for (const p of [P.versionedPut(value, true, true), P.versionedPutAll(new Map([['good', good], ['bad', value]]), true, true)]) {
            for (const wrapped of [p, p.when(F.never()), P.conditionalPut(F.always(), 42).andThen(p), new PriorityProcessor(p)]) {
              for (const send of [() => cache.invoke('one', wrapped), () => cache.invokeAll(['one'], wrapped),
                () => cache.invokeAll(F.always(), wrapped), () => cache.invokeAll([], wrapped)]) {
                await assert.rejects(send(), /JSON|POF/)
                rejected++
              }
            }
          }
        }
        assert.equal(await near.get('one'), 7)
        assert.equal(near.stats.invalidations, before)
      } finally {
        for (const [i, name] of methods.entries()) cache.client[name] = originals[i]
      }
      await observer.assertStored('one', 7)
      await observer.assertStored('other', 31)
      await observer.assertStored('good', undefined, false)
      await observer.assertStored('bad', undefined, false)
      assert.equal(await cache.invoke('one', P.conditionalPut(F.always(), null, false)), null)
      await observer.assertStored('one', null)
      assert.deepEqual(await cache.invoke('other', P.versionedPutAll(new Map(), true, true).andThen(P.extract())), [null, 31])
      await observer.assertStored('other', 31)
      if (format === 'json') {
        // Stock JsonObject implements Versionable; no application alias or binding is added.
        const first = { '@version': 1, score: 7 }, second = { '@version': 2, score: 11 }
        assert.equal(await cache.invoke('single', P.versionedPut(first, false, true)), null)
        await observer.assertStored('single', undefined, false)
        assert.equal(await cache.invoke('single', P.versionedPut(first, true, true)), null)
        await observer.assertStored('single', { '@version': 2, score: 7 })
        assert.deepEqual(await cache.invoke('single', P.versionedPut(first, true, true)), { '@version': 2, score: 7 })
        await observer.assertStored('single', { '@version': 2, score: 7 })
        assert.equal(await cache.invoke('single', P.versionedPut(second, false, false)), null)
        await observer.assertStored('single', { '@version': 3, score: 11 })
        assert.equal((await cache.invokeAll(['bulk'], P.versionedPutAll(new Map([['bulk', first]]), false, false))).size, 0)
        await observer.assertStored('bulk', undefined, false)
        assert.equal((await cache.invokeAll(['bulk'], P.versionedPutAll(new Map([['bulk', first]]), true, false))).size, 0)
        await observer.assertStored('bulk', { '@version': 2, score: 7 })
        assert.deepEqual(new Map(await cache.invokeAll(['bulk'], P.versionedPutAll(new Map([['bulk', first]]), false, true))),
          new Map([['bulk', { '@version': 2, score: 7 }]]))
        await observer.assertStored('bulk', { '@version': 2, score: 7 })
        assert.equal((await cache.invokeAll(['bulk'], P.versionedPutAll(new Map([['bulk', second]]), false, true))).size, 0)
        await observer.assertStored('bulk', { '@version': 3, score: 11 })
        positive = 8
      }
      await cache.set('reuse', 43)
      assert.equal(await cache.get('reuse'), 43)
      await observer.assertStored('reuse', 43)
      assert.equal(rejected, 128)
      assert.equal(observer.reads, 7 + positive)
      console.log('VERSIONED_VALUES', cacheProtocol, format, storage, rejected, observer.reads, positive)
    })
  })
}
