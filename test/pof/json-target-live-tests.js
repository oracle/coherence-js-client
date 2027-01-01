/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { it } = require('mocha')
const { Filters: F, Processors: P, PriorityProcessor } = require('../../lib')
const { withProcessorScenario } = require('./processor-scenario')

for (const cacheProtocol of ['v0', 'v1']) for (const storage of ['java', 'pof']) {
  it(`checks encoded bulk targets on ${cacheProtocol} json to ${storage}`, async function () {
    this.timeout(20000)
    await withProcessorScenario({ prefix: 'targets', cacheProtocol, format: 'json', storage }, async ({ cache, near, observer, before }) => {
      const proposal = { '@version': 1, score: 7 }
      const methods = ['waitForReady', 'invoke', 'invokeAll', 'putAll']
      const originals = methods.map(name => cache.client[name])
      try {
        for (const name of methods) cache.client[name] = assert.fail
        for (const make of [map => P.conditionalPutAll(F.always(), map), map => P.versionedPutAll(map, true)]) {
          const changed = () => {
            const later = { id: 2 }
            const first = { toJSON () { later.id = 1; return proposal } }
            return make(new Map([[{ id: 1 }, first], [later, proposal]]))
          }
          await assert.rejects(cache.invoke('one', changed()), /JSON bulk target/)
          const chain = P.conditionalPut(F.always(), 99).andThen(new PriorityProcessor(changed()))
          await assert.rejects(cache.invokeAll(['one', 'other'], chain), /JSON bulk target/)
        }
        const later = { id: 1 }
        const change = { toJSON () { later.id = 2; return 7 } }
        await assert.rejects(cache.setAll(new Map([['one', change], [{ id: 1 }, 7], [later, 8]])), /Duplicate JSON wire key/)
        assert.equal(later.id, 1)
        assert.equal(await near.get('one'), 7)
        assert.equal(near.stats.invalidations, before)
      } finally {
        for (const [i, name] of methods.entries()) cache.client[name] = originals[i]
      }
      await observer.assertStored('one', 7)
      await observer.assertStored('other', 31)
      await cache.invokeAll(['one', 'other'], P.conditionalPutAll(F.always(), new Map([['one', 0], ['other', null]])))
      await observer.assertStored('one', 0)
      await observer.assertStored('other', null)
      await cache.invokeAll(['insert'], P.versionedPutAll(new Map([['insert', proposal]]), true))
      await observer.assertStored('insert', { '@version': 2, score: 7 })
      assert.equal(await near.get('one'), 0)
      const edit = { toJSON () { entries.delete('last'); entries.set('new', 42); return false } }
      const entries = new Map([['first', edit], ['last', 55]])
      await cache.setAll(entries)
      await observer.assertStored('first', false)
      await observer.assertStored('last', 55)
      await observer.assertStored('new', null, false)
      console.log('JSON_BULK_TARGETS', cacheProtocol, 'json', storage, observer.reads)
    })
  })
}
