/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { it } = require('mocha')
const { Filters, Processors, Extractors, Aggregators } = require('../../lib')
const { withProcessorScenario } = require('./processor-scenario')

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`restricts returned keys on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(20000)
    await withProcessorScenario({ prefix: 'query-selection', cacheProtocol, format, storage }, async ({ cache, observer }) => {
      await cache.set('same', 7)
      const restricted = Filters.always().forKeys(new Set(['one', 'same', 'absent']))
      const selected = new Map([['one', 7], ['same', 7]])
      const entries = rows => new Map(rows.map(row => [row.key, row.value]))
      assert.deepEqual(entries(await Array.fromAsync(cache.streamEntries(restricted))), selected)
      assert.deepEqual((await Array.fromAsync(cache.streamKeys(restricted))).sort(), [...selected.keys()])
      assert.deepEqual(await Array.fromAsync(cache.streamValues(restricted)), [7, 7])
      assert.deepEqual(entries(await Array.fromAsync(await cache.entries(restricted))), selected)
      assert.deepEqual((await Array.fromAsync(await cache.keys(restricted))).sort(), [...selected.keys()])
      assert.deepEqual(await Array.fromAsync(await cache.values(restricted)), [7])
      assert.deepEqual(await Array.fromAsync(cache.streamValues(Filters.always().forKeys(new Set()))), [])
      const one = format === 'json' ? Filters.not(Filters.never()) : Filters.always().forKeys(new Set(['one']))
      if (format === 'json') one.toJSON = () => ({ '@class': 'filter.InKeySetFilter', filter: Filters.always(), keys: ['one'] })
      assert.deepEqual(await Array.fromAsync(cache.streamValues(one)), [7])
      const identity = Extractors.identity()
      assert.deepEqual([...await cache.invokeAll(one, Processors.extract(identity))], [['one', 7]])
      const reduced = await cache.aggregate(one, Aggregators.reduce(identity))
      assert.deepEqual(reduced, format === 'json' ? [{ key: 'one', value: 7 }] : new Map([['one', 7]]))
      await observer.assertStored('other', 31)
      console.log('QUERY_SELECTION', cacheProtocol, format, storage)
    })
  })
}
