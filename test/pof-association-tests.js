/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { Filters, Extractors, Processors, Aggregators, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { child, routed, pofTypes } = require('./pof/association')
const fixtures = require('./pof/fixtures')

const base = Filters.greater(Extractors.identity(), 10)
const requests = serializer => new util.RequestFactory('orders', '', serializer)

function controls (factory, key) {
  const result = []
  for (const query of [base.associatedWith(key), Filters.associatedWith(base, key)]) {
    for (const method of ['keySet', 'entrySet', 'values']) {
      result.push(Buffer.from(factory[method](query).getFilter_asU8()))
    }
  }
  return result
}

describe('Outermost associated queries', () => {
  it('matches all seven Java KeyAssociatedFilter frames including registered host keys', () => {
    const frames = fixtures('Association', 'ac3b14031d1cb06c20115400c3b2a5022bb40a2d9ec9b123bf081e76d85b0e33')
    const keys = { String: 'anchor', Boolean: false, Integer0: 0, Integer1: 1, Long: 1n, Child: child, Routed: routed }
    const context = new PofContext(pofTypes)
    const encoded = {}
    for (const [name, key] of Object.entries(keys)) {
      const anchor = context.serialize(key).subarray(1)
      for (const frame of controls(requests(context), key)) {
        assert.deepEqual(frame.subarray(-anchor.length - 1, -1), anchor)
        assert.deepEqual(frame, frames[name])
        encoded[name] = frame
      }
    }
    fixtures.checkFrames(frames, encoded)
  })

  it('keeps the JSON alias first and preserves false, zero and empty anchors', () => {
    const json = new util.JSONSerializer()
    for (const key of ['anchor', false, 0, 1, '']) {
      const expected = json.serialize({ '@class': 'filter.KeyAssociatedFilter', filter: base, hostKey: key })
      for (const frame of controls(requests(json), key)) assert.deepEqual(frame, expected)
    }
  })

  it('rejects unsupported anchors and invalid association scopes before sending', () => {
    const query = base.associatedWith('anchor')
    for (const key of [null, undefined, [], new Map(), new Set()]) {
      assert.throws(() => base.associatedWith(key), /anchor/)
    }
    for (const inner of [query, Filters.event(base), base.forKeys(new Set(['key'])), base.and(Filters.not(query))]) {
      assert.throws(() => inner.associatedWith('anchor'), /query-only/)
    }
    for (const serializer of [new util.JSONSerializer(), new PofContext()]) {
      const factory = requests(serializer)
      assert.throws(() => factory.keySet(base.associatedWith(child)), TypeError)
      for (const nested of [base.or(query), Filters.not(query), query.forKeys(new Set(['key']))]) {
        assert.throws(() => factory.entrySet(nested), /query-only|Unsupported POF/)
      }
      assert.throws(() => factory.mapListenerRequest(true, Filters.event(query)), /query-only|Unsupported POF/)
      assert.throws(() => factory.aggregate(query, Aggregators.count()), /query-only/)
      assert.throws(() => factory.invokeAll(query, Processors.extract()), /query-only/)
      assert.throws(() => factory.invoke('a', Processors.conditionalRemove(query)), /query-only|Unsupported POF/)
      const changed = base.associatedWith(1)
      changed.filter = Filters.event(base)
      assert.throws(() => factory.values(changed), /query-only/)
    }
  })
})
