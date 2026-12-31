/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { util, Processors: P, Filters: F, Aggregators: A, Extractors: E, processor, filter, PriorityProcessor } = require('../lib')
const { fixture } = require('./near/fixture')
const codec = new util.JSONSerializer()
const factory = new util.RequestFactory('guards', '', codec)
const invalid = () => [
  P.conditionalPut(undefined, 99), P.conditionalPut(null, 99), P.conditionalRemove(null),
  P.conditionalPutAll(null, new Map([['one', 99]])), P.nop().when(null),
  new processor.ConditionalProcessor(F.always(), null), new processor.CompositeProcessor(),
  new processor.CompositeProcessor(P.nop(), null), P.conditionalPut(F.not(null), 99),
  P.conditionalPut(F.all(F.always(), null), 99), P.conditionalPut(F.any(undefined), 99),
  P.conditionalPut(P.nop(), 99)
]

describe('JSON required control guards', () => {
  it('rejects missing and malformed guards through nested processors and empty selections', () => {
    for (const p of invalid()) for (const wrapped of [p, P.nop().andThen(p), new PriorityProcessor(p)]) {
      for (const send of [p => factory.invoke('one', p), p => factory.invokeAll(['one'], p),
        p => factory.invokeAll([], p), p => factory.invokeAll(F.always(), p)]) {
        assert.throws(() => send(wrapped), /Invalid JSON/)
      }
    }
  })

  it('validates the final wire shape after toJSON and getters', () => {
    const vanished = { '@class': 'filter.Custom', toJSON: () => undefined }
    const replaced = { '@class': 'filter.Custom', toJSON: () => null }
    for (const guard of [vanished, replaced]) assert.throws(() => factory.invoke('one', P.conditionalPut(guard, 0)), /Invalid JSON/)
    const p = P.conditionalPut(F.always(), 0)
    let reads = 0
    Object.defineProperty(p, 'filter', { enumerable: true, get: () => ++reads === 1 ? F.always() : null })
    assert.throws(() => factory.invoke('one', p), /Invalid JSON/)
    const rewriting = { toJSON: () => ({ '@class': 'processor.ConditionalRemove' }) }
    assert.throws(() => factory.invoke('one', rewriting), /Invalid JSON/)
    assert.doesNotThrow(() => factory.invoke('one', P.conditionalPut({ toJSON: () => F.always() }, null)))
  })

  it('keeps zero and nullable operands, optional comparators and custom controls intact', () => {
    for (const value of [0, false, '', null]) {
      const p = P.conditionalPut(F.always(), value, false)
      assert.deepEqual(Buffer.from(factory.invoke('one', p).getProcessor_asU8()), codec.serialize(p))
    }
    const custom = { '@class': 'example.CustomProcessor', filter: null }
    assert.deepEqual(Buffer.from(factory.invoke('one', custom).getProcessor_asU8()), codec.serialize(custom))
    const payload = { '@class': 'processor.ConditionalPut', filter: null }
    assert.doesNotThrow(() => factory.invoke('one', P.conditionalPut(F.always(), payload)))
    assert.doesNotThrow(() => factory.addIndex(E.identity(), false, null))
    assert.doesNotThrow(() => factory.aggregate(A.groupBy(E.identity(), A.count(), null)))
    assert.deepEqual(codec.serializeControl('comparator', null), codec.serialize(null))
    assert.doesNotThrow(() => codec.serializeControl('event', F.event(null)))
    assert.doesNotThrow(() => factory.invoke('one', P.update(null, null)))
  })

  it('distinguishes empty logical groups from missing children', () => {
    for (const guard of [F.all(), F.any()]) {
      const p = P.conditionalPut(guard, 0)
      assert.deepEqual(Buffer.from(factory.invoke('one', p).getProcessor_asU8()), codec.serialize(p))
    }
    for (const f of [new filter.AllFilter(undefined), new filter.AnyFilter(null), F.not(undefined)]) {
      assert.throws(() => factory.invoke('one', P.conditionalRemove(f)), /Invalid JSON/)
    }
  })

  it('bounds nested control traversal and rejects null filters inside aggregation wrappers', () => {
    let nested = F.always()
    for (let i = 0; i < 65; i++) nested = F.not(nested)
    assert.throws(() => factory.invoke('one', P.conditionalPut(nested, 0)), /JSON.*limit/)
    assert.throws(() => factory.aggregate(A.priority(A.groupBy(E.identity(), A.count(), F.not(null)))), /Invalid JSON/)
    const sparse = new processor.CompositeProcessor(P.nop())
    sparse.processors.length = 2
    assert.throws(() => factory.invoke('one', sparse), /Invalid JSON/)
  })

  it('fails before readiness, dispatch or a warm near-reader write fence', async () => {
    const { cache, single } = fixture(codec)
    const near = await cache.near()
    const warm = near.get('one')
    single[0].found(7)
    await warm
    const before = near.stats.invalidations
    cache.client.invoke = cache.client.invokeAll = cache.client.waitForReady = assert.fail
    for (const p of invalid()) {
      await assert.rejects(cache.invoke('one', p), /Invalid JSON/)
      await assert.rejects(cache.invokeAll(['one'], p), /Invalid JSON/)
      await assert.rejects(cache.invokeAll(F.always(), p), /Invalid JSON/)
      await assert.rejects(cache.invokeAll([], p), /Invalid JSON/)
    }
    assert.equal(await near.get('one'), 7)
    assert.equal(single.length, 1)
    assert.equal(near.stats.invalidations, before)
    await near.close()
  })
})
