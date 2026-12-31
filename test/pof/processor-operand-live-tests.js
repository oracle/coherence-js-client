/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { it } = require('mocha')
const { Filters: F, Processors: P, Extractors: E, extractor } = require('../../lib')
const { withProcessorScenario } = require('./processor-scenario')

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`rejects malformed processor operands before dispatch on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(20000)
    await withProcessorScenario({ prefix: 'operands', cacheProtocol, format, storage }, async ({ cache, near, observer, before }) => {
      const invalid = [P.increment(null, undefined), P.multiply(F.always(), 2), P.update(E.identity(), 42),
        P.update(new extractor.CompositeUpdater(null, new extractor.UniversalUpdater('n')), 7), P.invokeAccessor('')]
      const methods = ['waitForReady', 'invoke', 'invokeAll']
      const original = methods.map(name => cache.client[name])
      try {
        for (const name of methods) cache.client[name] = assert.fail
        for (const p of invalid) {
          const chain = P.conditionalPut(F.always(), 99).andThen(p)
          await assert.rejects(cache.invoke('one', chain), /JSON|POF/)
          await assert.rejects(cache.invokeAll(F.always(), chain), /JSON|POF/)
        }
        assert.equal(near.stats.invalidations, before)
        assert.equal(await near.get('one'), 7)
      } finally {
        for (const [i, name] of methods.entries()) cache.client[name] = original[i]
      }
      await observer.assertStored('one', 7)
      await observer.assertStored('other', 31)
      assert.equal(await cache.invoke('one', P.increment(null, 0)), 7)
      assert.equal(await cache.invoke('one', P.multiply(null, 2, true)), 7)
      await observer.assertStored('one', 14)
      assert.equal(await near.get('one'), 14)
      console.log('PROCESSOR_OPERANDS', cacheProtocol, format, storage, invalid.length * 2, observer.reads)
    })
  })
}
