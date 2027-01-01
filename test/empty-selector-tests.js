/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { Aggregators: A, Extractors: E, Filters, Processors: P, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { fixture } = require('./near/fixture')

const empty = [() => [], () => new Set(), function * () { yield * [] }]

for (const serializer of [new util.JSONSerializer(), new PofContext()]) {
  describe(serializer.format + ' explicit empty selectors', () => {
    it('encodes a never filter for empty aggregation without changing all-entry or singleton requests', () => {
      const factory = new util.RequestFactory('empty', '', serializer)
      const never = serializer.serializeControl
        ? serializer.serializeControl('filter', Filters.never()) : serializer.serialize(Filters.never())
      for (const create of empty) {
        const request = factory.aggregate(create(), A.count())
        assert.equal(request.getKeysList().length, 0)
        assert.deepEqual(Buffer.from(request.getFilter_asU8()), never)
      }
      assert.equal(factory.aggregate(A.count()).getFilter_asU8().length, 0)
      assert.equal(factory.aggregate([], A.count(), true).getFilter_asU8().length, 0)
      assert.equal(factory.aggregate(['one'], A.count()).getKeysList().length, 1)
      let iterations = 0
      const once = { * [Symbol.iterator] () { assert.equal(++iterations, 1); yield 'one' } }
      assert.equal(factory.aggregate(once, A.count()).getKeysList().length, 1)
    })

    it('does not dispatch empty processors, invalidate a warm reader, or wait for connectivity', async () => {
      const { cache, single } = fixture(serializer)
      const near = await cache.near()
      const warm = near.get('one')
      single[0].found(7)
      await warm
      cache.client.invokeAll = cache.client.waitForReady = assert.fail
      for (const create of empty) {
        assert.equal((await cache.invokeAll(create(), P.conditionalPut(Filters.always(), 42))).size, 0)
      }
      assert.equal(await near.get('one'), 7)
      assert.equal(single.length, 1)
      cache._released = true
      await assert.rejects(cache.invokeAll([], P.nop()), /inactive/)
      await near.close()
    })

    it('still validates controls and iterates a one-shot selector exactly once', async () => {
      const { cache } = fixture(serializer)
      cache.client.invokeAll = assert.fail
      let iterations = 0
      const once = { * [Symbol.iterator] () { assert.equal(++iterations, 1); yield * [] } }
      assert.equal((await cache.invokeAll(once, P.nop())).size, 0)
      if (serializer.format === 'json') {
        const extractor = E.extract('n')
        extractor.toJSON = () => null
        cache.client.waitForReady = assert.fail
        await assert.rejects(cache.aggregate([], A.longSum(extractor)), /extractor/)
      } else {
        await assert.rejects(cache.aggregate([], A.record()), /explicit keys/)
      }
    })
  })
}
