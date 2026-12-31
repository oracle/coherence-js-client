/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { it } = require('mocha')
const { filter, Filters: F, Extractors: E, Processors: P } = require('../../lib')
const { withProcessorScenario } = require('./processor-scenario')

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`keeps writes scoped after filter array reuse on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(20000)
    await withProcessorScenario({ prefix: 'arrays', cacheProtocol, format, storage }, async ({ cache, observer }) => {
      for (const Type of [filter.AllFilter, filter.AnyFilter]) {
        const parts = [F.equal(E.identity(), 7)]
        const write = P.conditionalPut(new Type(parts), 99)
        parts[0] = F.always()
        await cache.invokeAll(['one', 'other'], write)
        await observer.assertStored('one', 99)
        await observer.assertStored('other', 31)
        await cache.set('one', 7)
      }
      assert.equal(await cache.get('one'), 7)
      console.log('CONTROL_ARRAY_REUSE', cacheProtocol, format, storage, observer.reads)
    })
  })
}
