/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { it } = require('mocha')
const { Filters: F, Processors: P, PriorityProcessor } = require('../../lib')
const { withProcessorScenario } = require('./processor-scenario')

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`validates composite results on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(20000)
    await withProcessorScenario({ prefix: 'composite-results', cacheProtocol, format, storage }, async ({ cache, near, observer }) => {
      let operations = 0
      const invoke = p => { operations++; return cache.invoke('one', p) }
      const bulk = (selection, p) => { operations++; return cache.invokeAll(selection, p) }
      const pair = P.nop().andThen(P.conditionalPut(F.never(), 42, false))
      const skipped = pair.when(F.never())
      const nested = P.nop().andThen(pair).andThen(skipped)
      const expected = [true, [true, null], null]
      assert.deepEqual(await invoke(pair), [true, null])
      assert.equal(await invoke(skipped), null)
      assert.deepEqual(await invoke(nested), expected)
      assert.deepEqual(await invoke(new PriorityProcessor(nested)), expected)
      for (const selection of [['one', 'other'], F.always()]) {
        const results = await bulk(selection, new PriorityProcessor(nested))
        assert.equal(results.size, 2)
        for (const key of ['one', 'other']) assert.deepEqual(results.get(key), expected)
      }
      // Conditional processAll may omit a key instead of reporting a null row.
      for (const [key, value] of await bulk(['one', 'other'], skipped)) {
        assert.ok(key === 'one' || key === 'other')
        assert.equal(value, null)
      }
      assert.equal((await bulk(F.never(), nested)).size, 0)
      await observer.assertStored('one', 7)
      await observer.assertStored('other', 31)
      await cache.set('one', null)
      assert.deepEqual(await invoke(P.extract().andThen(P.extract())), [null, null])
      await observer.assertStored('one', null)
      assert.deepEqual(await invoke(P.conditionalPut(F.always(), 9, false).andThen(P.extract())), [null, 9])
      assert.equal(await near.get('one'), 9)
      await observer.assertStored('one', 9)
      assert.equal(await invoke(P.nop()), true)
      await cache.set('reuse', 43)
      assert.equal(await cache.get('reuse'), 43)
      await observer.assertStored('reuse', 43)
      assert.equal(operations, 11)
      assert.equal(observer.reads, 7)
      console.log('COMPOSITE_RESULTS', cacheProtocol, format, storage, operations, observer.reads)
    })
  })
}
