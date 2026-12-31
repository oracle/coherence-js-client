/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { util, Processors: P, Filters: F, Extractors: E, extractor, PriorityProcessor,
  ExtractorComparator, SafeComparator, InverseComparator, ChainedComparator } = require('../lib')
const { fixture } = require('./near/fixture')
const codec = new util.JSONSerializer()
const factory = new util.RequestFactory('required-extractors', '', codec)
const missing = () => [null, undefined, { toJSON: () => null }, { toJSON: () => undefined }]
const extract = value => Object.assign(P.extract(), { extractor: value })
const nested = value => [value, new extractor.ChainedExtractor([E.identity(), value]),
  new extractor.MultiExtractor([E.identity(), value]),
  { '@class': 'util.extractor.KeyExtractor', extractor: value },
  { '@class': 'util.extractor.ConditionalExtractor', filter: F.always(), extractor: value }]
const wrappers = p => [p, p.when(F.never()), P.conditionalPut(F.always(), 42).andThen(p), new PriorityProcessor(p)]
const invoke = p => [() => factory.invoke('one', p), () => factory.invokeAll(['one'], p),
  () => factory.invokeAll([], p), () => factory.invokeAll(F.always(), p)]

describe('Required extractor controls', () => {
  it('rejects missing extraction children through known processor wrappers', () => {
    for (const bad of missing()) for (const value of nested(bad)) for (const p of wrappers(extract(value))) {
      for (const send of invoke(p)) assert.throws(send, /Invalid JSON.*extractor/)
    }
    const omitted = P.extract()
    delete omitted.extractor
    assert.throws(() => factory.invoke('one', omitted), /Invalid JSON.*extractor/)
    assert.throws(() => factory.invoke('one', extract(F.always())), /Invalid JSON.*extractor/)
  })

  it('rejects invalid index extractors and nested comparator extractors', () => {
    for (const bad of missing()) for (const value of nested(bad)) {
      for (const send of [() => factory.addIndex(value, false, null),
        () => factory.addIndex(value, true, new SafeComparator()), () => factory.removeIndex(value)]) {
        assert.throws(send, TypeError)
      }
    }
    for (const bad of missing()) {
      const order = new ExtractorComparator(new extractor.ChainedExtractor([E.identity(), bad]))
      for (const comparator of [order, new SafeComparator(order), new ChainedComparator([new InverseComparator(order)])]) {
        assert.throws(() => factory.addIndex(E.identity(), true, comparator), /Invalid JSON.*extractor/)
      }
    }
  })

  it('checks final bytes after getters, custom handlers and complete control rewrites', () => {
    const changed = P.extract()
    let reads = 0
    Object.defineProperty(changed, 'extractor', { enumerable: true, get: () => ++reads === 1 ? E.identity() : null })
    assert.throws(() => factory.invoke('one', changed), /Invalid JSON.*extractor/)
    const rewrite = { toJSON: () => ({ '@class': 'util.processor.ExtractorProcessor' }) }
    assert.throws(() => factory.invoke('one', rewrite), /Invalid JSON.*extractor/)
    class Custom { constructor (value) { this.value = value } }
    class Handler extends util.TypeHandler {
      constructor () { super('test.Extractor') }
      handles (value) { return value instanceof Custom }
      replace (value) { return value.value }
      revive (value) { return value }
    }
    const old = util.JSONSerializer.typeHandlers.get('test.Extractor')
    util.JSONSerializer.addTypeHandler(new Handler())
    try {
      for (const value of [null, undefined]) {
        assert.throws(() => factory.invoke('one', extract(new Custom(value))), /JSON/)
        assert.throws(() => factory.addIndex(new Custom(value)), TypeError)
        assert.throws(() => factory.removeIndex(new Custom(value)), TypeError)
      }
      assert.doesNotThrow(() => factory.invoke('one', extract(new Custom(E.identity()))))
    } finally {
      if (old) util.JSONSerializer.addTypeHandler(old)
      else util.JSONSerializer.typeHandlers.delete('test.Extractor')
    }
  })

  it('preserves identity defaults, optional comparators, custom controls and application data', () => {
    for (const value of [undefined, null, '']) {
      assert.deepEqual(Buffer.from(factory.invoke('one', P.extract(value)).getProcessor_asU8()), codec.serialize(P.extract(E.identity())))
    }
    for (const value of [E.identity(), E.key(), E.extract('name'), new extractor.UniversalExtractor('   '), new extractor.ChainedExtractor([E.identity()]),
      new extractor.MultiExtractor([E.identity()]), { '@class': 'example.Extractor', extractor: null },
      new extractor.UniversalExtractor('method()', [null, { '@class': 'extractor.MultiExtractor' }])]) {
      assert.deepEqual(Buffer.from(factory.invoke('one', extract(value)).getProcessor_asU8()), codec.serialize(extract(value)))
      assert.deepEqual(Buffer.from(factory.addIndex(value, false, null).getExtractor_asU8()), codec.serialize(value))
      assert.deepEqual(Buffer.from(factory.removeIndex(value).getExtractor_asU8()), codec.serialize(value))
    }
    for (const comparator of [undefined, null, new SafeComparator(), new InverseComparator(),
      new SafeComparator(new ExtractorComparator(E.identity()))]) assert.doesNotThrow(() => factory.addIndex(E.identity(), true, comparator))
    for (const p of [P.conditionalPut(F.always(), null), P.update(null, null), P.increment(null, 0),
      P.conditionalPut(F.always(), { '@class': 'processor.ExtractorProcessor', extractor: null }),
      { '@class': 'example.Processor', extractor: null }]) assert.doesNotThrow(() => factory.invoke('one', p))
  })

  it('bounds traversal and checks missing arrays, sparse children and wrong kinds', () => {
    for (const value of [null, undefined, {}, [], [null], new Array(1), [F.always()]]) {
      for (const Constructor of [extractor.MultiExtractor, extractor.ChainedExtractor]) {
        assert.throws(() => factory.invoke('one', extract(new Constructor(value))), /JSON/)
      }
    }
    for (const value of [new extractor.UniversalUpdater('n'), new extractor.CompositeUpdater('n'),
      ...[null, undefined, ''].map(name => new extractor.UniversalExtractor(name)),
      ...[[], [E.identity()], [E.identity(), null], [E.identity(), E.identity(), E.identity()]]
        .map(extractors => ({ '@class': 'util.extractor.ComparisonValueExtractor', extractors }))]) {
      assert.throws(() => factory.invoke('one', extract(value)), /JSON/)
      assert.throws(() => factory.addIndex(value), /JSON/)
      assert.throws(() => factory.removeIndex(value), /JSON/)
    }
    let value = E.identity()
    for (let i = 0; i < 65; i++) value = new extractor.ChainedExtractor([value])
    assert.throws(() => factory.addIndex(value), /JSON.*limit/)
    assert.throws(() => factory.removeIndex(new extractor.MultiExtractor(new Array(100001).fill(E.identity()))), /JSON.*limit/)
  })

  it('rejects before readiness, RPC or warm near-reader invalidation', async () => {
    const { cache, single } = fixture(codec)
    const near = await cache.near()
    try {
      const fill = near.get('one'); single[0].found(7); await fill
      const before = near.stats.invalidations
      for (const name of ['waitForReady', 'invoke', 'invokeAll', 'addIndex', 'removeIndex']) cache.client[name] = assert.fail
      for (const bad of missing()) for (const value of nested(bad)) {
        for (const p of wrappers(extract(value))) for (const send of [() => cache.invoke('one', p),
          () => cache.invokeAll(['one'], p), () => cache.invokeAll([], p), () => cache.invokeAll(F.always(), p)]) {
          await assert.rejects(send(), /JSON/)
        }
        await assert.rejects(cache.addIndex(value), TypeError)
        await assert.rejects(cache.removeIndex(value), TypeError)
      }
      assert.equal(await near.get('one'), 7)
      assert.equal(single.length, 1)
      assert.equal(near.stats.invalidations, before)
    } finally { await near.close() }
  })
})
