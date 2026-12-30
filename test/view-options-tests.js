/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { Extractors, Filters, event, ViewCapacityError } = require('../lib')
const { ServerExtraction } = require('../lib/view-predicate')
const { ViewGeneration } = require('../lib/view-generation')
const { fixture } = require('./view/fixture')

async function settled (view) {
  const deadline = performance.now() + 1000
  do {
    await new Promise(resolve => setImmediate(resolve))
  } while (view.metrics.pendingKeys && performance.now() < deadline)
  assert.equal(view.metrics.pendingKeys, 0)
}

const all = Filters.always()
const byKey = Filters.equal(Extractors.key(), 'ok')

describe('Local view selection', () => {
  it('detaches keys and rows and fences the last callback', async () => {
    const { cache, row } = fixture()
    cache.read = () => [row({ id: 1 }, { balance: 1 })]
    const view = await cache.view(all)
    const [[key, value]] = view.select()
    key.id = 2
    value.balance = 2
    assert.deepEqual(view.select(), [[{ id: 1 }, { balance: 1 }]])
    assert.throws(() => view.select(async () => true), /synchronous/)
    assert.throws(() => view.select(() => {
      cache.internalEmitter.emit(event.MapLifecycleEvent.TRUNCATED)
      return false
    }), /truncate/)
    await view.close()
  })

  it('keeps nulls out of ranges and maintains numeric order across bucket changes', async () => {
    const { cache, row, dirty } = fixture()
    let x = 10
    cache.read = pass => pass === 1 ? [row('x', x), row('y', 2), row('z', 2), row('n', null)] : [row('x', x)]
    const view = await cache.projectedView(all, v => v)
    const index = view.index()
    assert.deepEqual(index.rangeKeys(), ['y', 'z', 'x'])
    assert.deepEqual(index.rangeKeys(null, 2, true, false), [])
    assert.deepEqual(index.rangeKeys(2, 10, false), ['x'])
    assert.deepEqual(index.rangeKeys(10, 2), [])
    assert.deepEqual(index.keys(null), ['n'])
    assert.throws(() => index.rangeKeys('a'), /scalar type/)
    x = 1
    dirty('x')
    await settled(view)
    assert.deepEqual(index.rangeKeys(), ['x', 'y', 'z'])
    await view.close()
    assert.throws(() => index.rangeKeys(), /closed|invalidated/)
  })
})

describe('Verified extracted views', () => {
  for (const [keys, results, message] of [
    [['a', 'b'], ['a'], /Incomplete/], [['a'], ['a', 'a'], /Unexpected/],
    [['a'], ['b'], /Unexpected/], [['a', 'a'], ['a'], /Duplicate/],
    [['a', 'b', 'c'], [], ViewCapacityError]
  ]) {
    it('checks the v0 key witness for ' + keys + ' against ' + results, async () => {
      const { cache, row } = fixture()
      cache.streamViewKeys = () => keys.map(key => cache.keySpace.fromKey(key))
      cache.streamViewExtraction = () => results.map(key => row(key, 1))
      const generation = new ViewGeneration(cache, cache.serializer, cache.internalEmitter, all,
        { maxEntries: 2 }, new ServerExtraction(Extractors.identity()))
      await assert.rejects(generation.start(), message)
      await generation.close()
    })
  }

  it('uses identical filters for verification and extraction during bootstrap and repair', async () => {
    const { cache, selectors, row, dirty } = fixture()
    let calls = 0
    let predicate
    cache.streamViewKeys = query => {
      predicate = query
      return [cache.keySpace.fromKey('a')]
    }
    cache.streamViewExtraction = (query, property) => {
      assert.equal(query, predicate)
      assert.equal(property.name, 'name')
      return [row('a', ++calls)]
    }
    const property = Extractors.extract('name')
    const view = await cache.extractedView(all, property)
    assert.equal(selectors[0].mask, 0x14)
    assert.equal(selectors[1].filter.mask, 0x29)
    property.name = 'other'
    assert.equal(view.get('a'), 1)
    dirty('a')
    await settled(view)
    assert.equal(view.get('a'), 2)
    assert.ok(predicate.keys.has('a'))
    await view.close()
  })

  it('rejects key and method extraction before opening either listener', async () => {
    const { cache, selectors } = fixture()
    for (const property of [Extractors.key(), Extractors.extract('length()')]) {
      await assert.rejects(cache.extractedView(all, property), TypeError)
    }
    assert.equal(selectors.length, 0)
  })
})

describe('Guarded view mutations', () => {
  it('rejects value-sensitive guards before subscribing', async () => {
    const { cache, selectors } = fixture()
    for (const predicate of [Filters.present(), byKey.or(Filters.equal(Extractors.identity(), 1))]) {
      await assert.rejects(cache.writableView(predicate), /key-only/)
    }
    assert.equal(selectors.length, 0)
  })

  it('withdraws an uncertain generation and never replays an ambiguous mutation', async () => {
    const { cache } = fixture()
    let writes = 0
    cache.invoke = async () => {
      writes++
      return [true, 'unexpected']
    }
    const view = await cache.writableView(byKey)
    await assert.rejects(view.set('ok', 1), /decision/)
    assert.throws(() => view.select(), /synchronized/)
    await view.whenReady()
    assert.equal(writes, 1)
    await view.close()
    await assert.rejects(view.delete('ok'), /closed/)
    assert.equal(writes, 1)
  })
})
