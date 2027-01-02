/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { util, filter, Filters: F, Extractors: E, Processors: P, CacheEventFilter,
  SemiLiteEventFilter, ValueChangeEventFilter } = require('../lib')
const { EventProjection } = require('../lib/event-projection')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')

const invalid = [0, 64, -1, 1.5, NaN, Infinity, -Infinity, '1', null, undefined, false, true, {}, [], 0x100000001]
const json = new util.JSONSerializer()
const factory = new util.RequestFactory('masks', '', json)
const raw = (type, mask = 7, syntheticMask = 3) => ({ '@class': type, mask, syntheticMask, filter: F.always() })
const transformed = value => ({ '@class': 'util.filter.MapEventTransformerFilter', filter: value,
  transformer: { '@class': 'util.transformer.ExtractorEventTransformer', extractorNew: E.identity() } })

describe('Event selector mask validation', () => {
  it('rejects invalid direct event construction without coercion', () => {
    for (const mask of invalid) {
      for (const make of [() => new filter.MapEventFilter(mask), () => F.event(F.always(), mask),
        () => new CacheEventFilter(mask, null, 3), () => new SemiLiteEventFilter(mask)]) {
        // Undefined selects the documented default on APIs with a default parameter.
        if (mask !== undefined) assert.throws(make, /event mask/)
      }
    }
    assert.throws(() => new filter.MapEventFilter(undefined), /event mask/)
  })

  for (const name of ['MapEventFilter', 'CacheEventFilter']) {
    it('checks final ' + name + ' masks through hooks and transformed selectors', () => {
      for (const prefix of ['filter.', 'util.filter.']) for (const mask of invalid) {
        const value = raw(prefix + name)
        value.mask = mask
        for (const wrap of [v => v, transformed]) {
          let calls = 0
          const source = F.event(F.always())
          source.toJSON = () => { calls++; return wrap(value) }
          assert.throws(() => factory.eventTarget(source), /event mask/)
          assert.equal(calls, 1)
        }
      }
    })
  }

  it('checks final cache origins independently of the event mask', () => {
    for (const prefix of ['filter.', 'util.filter.']) for (const origin of [...invalid, 4, 63]) {
      const value = raw(prefix + 'CacheEventFilter')
      value.syntheticMask = origin
      for (const wrap of [v => v, transformed]) {
        assert.throws(() => factory.eventTarget({ toJSON: () => wrap(value) }), /event origin/)
      }
    }
  })

  it('validates custom handler output after one encoding', () => {
    class Selector { constructor (value) { this.value = value } }
    let calls = 0
    const handler = { type: 'mask-test-selector', handles: v => v instanceof Selector,
      replace: v => { calls++; return v.value }, revive: v => v }
    util.JSONSerializer.addTypeHandler(handler)
    try {
      for (const value of [raw('filter.MapEventFilter', 64), raw('filter.CacheEventFilter', 7, 4)]) {
        calls = 0
        assert.throws(() => factory.eventTarget(new Selector(value)), /event mask|event origin/)
        assert.equal(calls, 1)
        calls = 0
        assert.throws(() => factory.eventTarget(transformed(new Selector(value))), /event mask|event origin/)
        assert.equal(calls, 1)
      }
    } finally { util.JSONSerializer.typeHandlers.delete(handler.type) }
  })

  it('rechecks mutable selectors and projection children at the encoding boundary', () => {
    for (const codec of [json, new PofContext()]) {
      const requests = new util.RequestFactory('masks', '', codec)
      const selector = F.event(F.always())
      const projection = new EventProjection(F.always(), E.identity())
      for (const mask of invalid) {
        selector.mask = mask
        projection.filter.mask = mask
        assert.throws(() => requests.eventTarget(selector), /event mask/)
        assert.throws(() => requests.eventTarget(projection), /event mask/)
      }
    }
  })

  it('checks cache-event state at both encoding boundaries', () => {
    for (const codec of [json, new PofContext()]) {
      const requests = new util.RequestFactory('masks', '', codec)
      for (const field of ['mask', 'syntheticMask']) for (const value of invalid) {
        const selector = Object.assign(Object.create(CacheEventFilter.prototype), {
          '@class': 'util.filter.CacheEventFilter', mask: 7, syntheticMask: 3, filter: F.always(), [field]: value
        })
        assert.throws(() => requests.eventTarget(selector), /event mask|event origin/)
      }
    }
  })

  it('encodes the exact POF mask values that were validated', () => {
    let masks = 0
    let origins = 0
    const selector = Object.create(CacheEventFilter.prototype)
    Object.defineProperties(selector, {
      mask: { get: () => ++masks === 1 ? 7 : 0 },
      syntheticMask: { get: () => ++origins === 1 ? 3 : 0 },
      filter: { value: F.always() }
    })
    const bytes = new PofContext().serializeControl('event', selector)
    const fields = new Map(new PofSerializer().deserialize(bytes).fields)
    assert.equal(fields.get(0).value, 7)
    assert.equal(fields.get(10).value, 3)
    assert.equal(masks, 1)
    assert.equal(origins, 1)
  })

  it('preserves all valid event combinations, origins and defaults', () => {
    for (let mask = 1; mask <= 63; mask++) {
      for (const prefix of ['filter.', 'util.filter.']) {
        const map = raw(prefix + 'MapEventFilter', mask)
        assert.deepEqual(factory.eventTarget(map).bytes, json.serialize(map))
        for (const origin of [1, 2, 3]) {
          const cache = raw(prefix + 'CacheEventFilter', mask, origin)
          assert.deepEqual(factory.eventTarget(transformed(cache)).bytes, json.serialize(transformed(cache)))
        }
      }
    }
    assert.equal(new filter.MapEventFilter(F.always()).mask, 29)
    assert.equal(F.event(null).mask, 29)
    assert.equal(F.event(F.always(), undefined).mask, 29)
    assert.equal(new EventProjection(null, E.identity()).filter.mask, 7)
    assert.equal(new SemiLiteEventFilter().mask, 7)
    assert.doesNotThrow(() => factory.eventTarget(new ValueChangeEventFilter(E.identity())))
  })

  it('keeps application values and unknown controls opaque', () => {
    const value = raw('util.filter.CacheEventFilter', 0, 4)
    const custom = { '@class': 'example.Selector', mask: 0, filter: value }
    assert.deepEqual(factory.eventTarget(custom).bytes, json.serialize(custom))
    assert.doesNotThrow(() => factory.eventTarget(F.event(F.equal(E.identity(), value))))
    assert.doesNotThrow(() => factory.invoke('one', P.conditionalPut(F.always(), value)))
    assert.deepEqual(json.serialize(value), Buffer.from('\x15' + JSON.stringify(value)))
  })
})
