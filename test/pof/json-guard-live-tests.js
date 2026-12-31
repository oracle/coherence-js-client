/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { it } = require('mocha')
const { Filters: F, Processors: P, Extractors: E, processor } = require('../../lib')
const { withProcessorScenario } = require('./processor-scenario')

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`validates conditional guards on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(30000)
    await withProcessorScenario({ prefix: 'json-guards', cacheProtocol, format, storage }, async ({ cache, near, observer, before }) => {
      let rejected = 0
      const methods = ['waitForReady', 'invoke', 'invokeAll']
      const originals = methods.map(name => cache.client[name])
      try {
        for (const name of methods) cache.client[name] = assert.fail
        const invalid = [P.conditionalPut(undefined, 99), P.conditionalPut(null, 99),
          P.conditionalRemove(null), P.nop().when(null), new processor.CompositeProcessor(),
          new processor.ConditionalProcessor(F.always(), null),
          P.nop().andThen(P.conditionalPut(null, 99)), P.conditionalPut(F.all(F.always(), null), 99)]
        for (const p of invalid) for (const send of [() => cache.invoke('one', p),
          () => cache.invokeAll(['one'], p), () => cache.invokeAll(F.always(), p), () => cache.invokeAll([], p)]) {
          await assert.rejects(send(), /JSON|POF/)
          rejected++
        }
        assert.equal(await near.get('one'), 7)
        assert.equal(near.stats.invalidations, before)
      } finally {
        for (const [i, name] of methods.entries()) cache.client[name] = originals[i]
      }
      await observer.assertStored('one', 7)
      await observer.assertStored('other', 31)
      for (const value of [0, false, '', null]) {
        assert.equal(await cache.invoke('one', P.conditionalPut(F.always(), value, false)), null)
        assert.equal(await cache.invoke('one', P.conditionalRemove(F.never(), true)), value)
        await observer.assertStored('one', value)
      }
      assert.equal((await cache.invokeAll(['one', 'other'], P.conditionalPut(F.any(), 99, false))).size, 0)
      await observer.assertStored('one', null)
      await observer.assertStored('other', 31)
      assert.equal((await cache.invokeAll(['one', 'other'], P.conditionalPut(F.all(), 0, false))).size, 0)
      await observer.assertStored('one', 0)
      await observer.assertStored('other', 0)
      await cache.addIndex(E.identity(), false, null)
      await cache.removeIndex(E.identity())
      await cache.set('reuse', 43)
      assert.equal(await cache.get('reuse'), 43)
      await observer.assertStored('reuse', 43)
      assert.equal(rejected, 32)
      assert.equal(observer.reads, 13)
      console.log('JSON_GUARD_VALIDATION', cacheProtocol, format, storage, rejected, observer.reads)
    })
  })
}
