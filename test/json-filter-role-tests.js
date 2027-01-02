/*
 * Copyright (c) 2026, 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { util, Filters: F, Processors: P, Aggregators: A, Extractors: E, PriorityProcessor,
  CacheEventFilter, EventOrigin, ValueChangeEventFilter } = require('../lib')
const { EventProjection } = require('../lib/event-projection')
const { ViewPredicate } = require('../lib/view-predicate')
const { pager } = require('../lib/query-pager')

const codec = new util.JSONSerializer()
const factory = new util.RequestFactory('filter-roles', '', codec)
const eventOnly = F.event(F.always())
const rejected = /Listener-only event filter/

describe('JSON filter roles', () => {
  it('checks encoded key restrictions before freezing a view or pager', () => {
    const predicate = F.not(F.never())
    predicate.toJSON = () => F.always().forKeys(new Set([9])).toJSON()
    assert.throws(() => new ViewPredicate(predicate, codec), /Key restrictions/)
    assert.throws(() => pager(codec, predicate, 2), /Key restrictions/)
    assert.throws(() => factory.aggregate(A.groupBy(E.identity(), A.count(), predicate)), /outermost/)
  })

  it('rejects event selectors inside entry predicates and query wrappers', () => {
    for (const predicate of [eventOnly, F.not(eventOnly), F.all(F.always(), eventOnly),
      F.any(eventOnly), F.never().and(eventOnly), F.never().or(eventOnly),
      eventOnly.xor(F.always()), eventOnly.forKeys(new Set(['one']))]) {
      for (const send of [() => factory.entrySet(predicate), () => factory.keySet(predicate),
        () => factory.values(predicate), () => factory.invokeAll(predicate, P.nop()),
        () => factory.aggregate(predicate, A.count())]) assert.throws(send, rejected)
    }
    for (const name of ['PriorityFilter', 'LimitFilter', 'KeyAssociatedFilter', 'PartitionedFilter']) {
      const wrapped = { '@class': 'util.filter.' + name, filter: eventOnly }
      assert.throws(() => factory.keySet(wrapped), rejected)
    }
    const range = F.between(E.identity(), 1, 3)
    range.filters[1] = eventOnly
    assert.throws(() => factory.keySet(range), rejected)
  })

  it('checks final JSON aliases even when an application changes the selector at serialization', () => {
    for (const prefix of ['filter.', 'util.filter.']) {
      for (const name of ['MapEventFilter', 'CacheEventFilter', 'MapEventTransformerFilter', 'ValueChangeEventFilter']) {
        let calls = 0
        const replacement = {
          toJSON () {
            calls++
            return { '@class': prefix + name, filter: F.always() }
          }
        }
        assert.throws(() => factory.entrySet(replacement), rejected)
        assert.equal(calls, 1)
        assert.throws(() => factory.invoke('one', P.conditionalPut(replacement, 42)), rejected)
      }
    }
    const predicate = F.not(F.never())
    predicate.toJSON = () => eventOnly
    assert.throws(() => new ViewPredicate(predicate, codec), rejected)
    assert.throws(() => pager(codec, predicate, 2), rejected)
  })

  it('checks guards, conditional indexes and group HAVING inside nested controls', () => {
    for (const p of [P.conditionalPut(eventOnly, 0), P.conditionalRemove(eventOnly),
      P.conditionalPutAll(eventOnly, new Map()), P.nop().when(eventOnly)]) {
      const nested = new PriorityProcessor(P.nop().andThen(p))
      assert.throws(() => factory.invoke('one', nested), rejected)
      assert.throws(() => factory.invokeAll([], nested), rejected)
    }
    const index = { '@class': 'util.extractor.ConditionalExtractor', filter: eventOnly, extractor: E.identity() }
    assert.throws(() => factory.addIndex(index), rejected)
    assert.throws(() => factory.removeIndex(index), rejected)
    const group = A.groupBy(E.identity(), A.count(), F.not(eventOnly))
    assert.throws(() => factory.aggregate(A.priority(group)), rejected)
  })

  it('follows conditional extractors in comparisons, aggregations, ordering and projections', () => {
    const conditional = { '@class': 'extractor.ConditionalExtractor', filter: eventOnly, extractor: E.identity() }
    const comparison = F.equal(E.identity(), 7)
    comparison.extractor = conditional
    assert.throws(() => factory.keySet(comparison), rejected)
    const group = A.groupBy(E.identity(), A.count())
    group.extractor = conditional
    assert.throws(() => factory.aggregate(group), rejected)
    const top = A.top(1).orderBy('name')
    top.comparator.comparator.extractor = conditional
    assert.throws(() => factory.aggregate(top), rejected)
    const projection = new EventProjection(F.always(), E.identity())
    projection.transformer.extractorNew = conditional
    assert.throws(() => factory.eventTarget(projection), rejected)
  })

  it('allows event selectors only at listener and transformer boundaries', () => {
    const projection = new EventProjection(F.greater(E.identity(), 0), E.identity())
    for (const selector of [eventOnly, F.event(null), new ValueChangeEventFilter(E.identity()),
      new CacheEventFilter(7, F.always(), EventOrigin.Natural), projection]) {
      assert.deepEqual(factory.eventTarget(selector).bytes, codec.serialize(selector))
    }
    assert.throws(() => factory.eventTarget(F.event(F.not(eventOnly))), rejected)
    projection.filter = F.event(eventOnly)
    assert.throws(() => factory.eventTarget(projection), rejected)
    assert.throws(() => factory.eventTarget({ ...projection, filter: eventOnly, transformer: eventOnly }), rejected)
    assert.throws(() => factory.eventTarget({ '@class': 'util.filter.CacheEventFilter', mask: 7, syntheticMask: 3, filter: eventOnly }), rejected)
  })

  it('keeps custom controls opaque and accepts event-shaped application data', () => {
    const application = { '@class': 'example.Custom', filter: eventOnly }
    for (const predicate of [application, F.equal(E.identity(), eventOnly), F.all(), F.any()]) {
      assert.deepEqual(codec.serializeControl('filter', predicate), codec.serialize(predicate))
    }
    assert.doesNotThrow(() => factory.invoke('one', P.conditionalPut(F.always(), eventOnly)))
    assert.doesNotThrow(() => factory.aggregate(A.groupBy(E.identity(), A.count(), null)))
  })
})
