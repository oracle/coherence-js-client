/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { it } = require('mocha')
const { Filters: F, Processors: P, Extractors: E, extractor, PriorityProcessor,
  ConditionalExtractor, ExtractorComparator, SafeComparator, InverseComparator, ChainedComparator } = require('../../lib')
const { withProcessorScenario } = require('./processor-scenario')
const extract = value => Object.assign(P.extract(), { extractor: value })

async function rejectComparatorExtractors (cache, missing) {
  let count = 0
  for (const value of missing) {
    const order = new ExtractorComparator(new extractor.ChainedExtractor([E.identity(), value]))
    for (const comparator of [order, new SafeComparator(order), new ChainedComparator([new InverseComparator(order)])]) {
      await assert.rejects(cache.addIndex(E.identity(), true, comparator), TypeError)
      count++
    }
  }
  return count
}

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`validates required extractors on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(30000)
    await withProcessorScenario({ prefix: 'required-extractors', cacheProtocol, format, storage }, async ({ cache, near, observer, before }) => {
      let rejected = 0
      const methods = ['waitForReady', 'invoke', 'invokeAll', 'addIndex', 'removeIndex']
      const originals = methods.map(name => cache.client[name])
      try {
        for (const name of methods) cache.client[name] = assert.fail
        const missing = [null, undefined, { toJSON: () => null }, { toJSON: () => undefined }]
        const bad = missing.flatMap(value => [value, new extractor.ChainedExtractor([E.identity(), value]),
          new extractor.MultiExtractor([E.identity(), value]), E.key(new extractor.ChainedExtractor([value]))])
        bad.push(new extractor.UniversalUpdater('n'), new extractor.CompositeUpdater('n'),
          new extractor.MultiExtractor([]), new extractor.ChainedExtractor([]),
          ...[null, undefined, ''].map(name => new extractor.UniversalExtractor(name)))
        for (const value of bad) {
          const p = extract(value)
          for (const wrapped of [p, p.when(F.never()), P.conditionalPut(F.always(), 42).andThen(p), new PriorityProcessor(p)]) {
            for (const send of [() => cache.invoke('one', wrapped), () => cache.invokeAll(['one'], wrapped),
              () => cache.invokeAll(F.always(), wrapped), () => cache.invokeAll([], wrapped)]) {
              await assert.rejects(send(), TypeError)
              rejected++
            }
          }
          for (const send of [() => cache.addIndex(value, false, null),
            () => cache.addIndex(value, true, new SafeComparator()), () => cache.removeIndex(value)]) {
            await assert.rejects(send(), TypeError)
            rejected++
          }
        }
        rejected += await rejectComparatorExtractors(cache, missing)
        assert.equal(await near.get('one'), 7)
        assert.equal(near.stats.invalidations, before)
      } finally { for (const [i, name] of methods.entries()) cache.client[name] = originals[i] }
      await observer.assertStored('one', 7)
      await observer.assertStored('other', 31)
      for (const value of [undefined, null, '']) assert.equal(await cache.invoke('one', P.extract(value)), 7)
      assert.equal(await cache.invoke('one', new PriorityProcessor(P.extract(E.identity()))), 7)
      assert.equal(await cache.invoke('one', P.extract(new extractor.ChainedExtractor([E.identity(), E.identity()]))), 7)
      // Inspect both results before crossing formats: old JSON serializers cannot encode
      // the ImmutableArrayList.ListView restored from a POF multi-extractor result.
      const multi = new extractor.MultiExtractor([E.identity(), E.identity()])
      assert.equal(await cache.invoke('one', P.extract(new extractor.ChainedExtractor([
        multi, new extractor.UniversalExtractor('toString()')
      ]))), '[7, 7]')
      assert.equal(await cache.invoke('one', P.extract(E.key())), 'one')
      for (const value of [E.identity(), new extractor.ChainedExtractor([E.identity(), E.identity()]),
        new extractor.MultiExtractor([E.identity(), E.identity()]), new ConditionalExtractor(F.greater(E.identity(), 0), E.identity())]) {
        await cache.addIndex(value, false, null)
        await cache.removeIndex(value)
      }
      await cache.addIndex(E.identity(), true, new SafeComparator(new ExtractorComparator(E.identity())))
      await cache.removeIndex(E.identity())
      assert.equal(await cache.invoke('one', P.conditionalPut(F.always(), null)), null)
      assert.equal(await cache.invoke('one', P.extract()), null)
      await observer.assertStored('one', null)
      await cache.set('reuse', 43)
      assert.equal(await cache.get('reuse'), 43)
      await observer.assertStored('reuse', 43)
      assert.equal(rejected, 449)
      assert.equal(observer.reads, 6)
      console.log('REQUIRED_EXTRACTORS', cacheProtocol, format, storage, rejected, observer.reads)
    })
  })
}
