/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { describe, it } = require('mocha')
const { Filters, Extractors, Processors, EventOrigin, CacheEventFilter, SemiLiteEventFilter,
  ValueChangeEventFilter, PriorityFilter, PriorityProcessor, ConditionalExtractor, SafeComparator } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { pager } = require('../lib/query-pager')

const pof = new PofContext()
const id = Extractors.identity()
const greater = Filters.greater(id, 10)
const scheduled = { schedulingPriority: 1, requestTimeout: 2000, executionTimeout: -1 }
const extract = Processors.extract(id)

describe('Event, index and scheduling controls', () => {
  it('matches all Java ExtendFixtures', () => {
    const frames = {
      change: ['event', new ValueChangeEventFilter(id)],
      length: ['event', new ValueChangeEventFilter(Extractors.extract('length()'))],
      natural: ['event', new CacheEventFilter(7, null, EventOrigin.Natural)],
      synthetic: ['event', new CacheEventFilter(4, greater, EventOrigin.Synthetic)],
      semi: ['event', new SemiLiteEventFilter()],
      'conditional-false': ['extractor', new ConditionalExtractor(greater, id)],
      'conditional-true': ['extractor', new ConditionalExtractor(greater, id, true)],
      filter: ['filter', new PriorityFilter(greater)],
      processor: ['processor', new PriorityProcessor(extract)],
      'scheduled-filter': ['filter', new PriorityFilter(greater, scheduled)],
      'scheduled-processor': ['processor', new PriorityProcessor(extract, scheduled)]
    }
    const expected = fs.readFileSync(__dirname + '/pof/ExtendFixtures.hex', 'utf8').trim().split('\n')
    assert.deepEqual(Object.entries(frames).map(([name, args]) =>
      name + ' ' + pof.serializeControl(...args).toString('hex')), expected)
  })

  it('rejects unsupported uses and invalid scheduling options locally', () => {
    assert.throws(() => JSON.stringify(new SemiLiteEventFilter()), /require POF/)
    assert.throws(() => new CacheEventFilter(0, null, 2), RangeError)
    assert.throws(() => new CacheEventFilter(7, null, 0), RangeError)
    assert.throws(() => new PriorityFilter(new ValueChangeEventFilter(id)), TypeError)
    assert.throws(() => new ConditionalExtractor(greater, Extractors.key()), TypeError)
    for (const options of [{ executionTimeout: 1.5 }, { requestTimeout: -2 }, { schedulingPriority: 3 }]) {
      assert.throws(() => new PriorityFilter(greater, options), RangeError)
      assert.throws(() => new PriorityProcessor(extract, options), RangeError)
    }
  })
})

describe('Server page navigation', () => {
  it('matches the Java LimitFilter frames used in Go #249', async () => {
    const frames = []
    for (const order of [undefined, new SafeComparator()]) {
      const pages = pager(pof, Filters.greater(id, 0), 2, order, async function * (filter) {
        yield pof.serializeControl('filter', filter).toString('hex')
      })
      if (!order) frames.push(...await pages.page(0))
      frames.push(...await pages.page(1))
    }
    assert.deepEqual(frames, [
      '158e0100008601000034004001410040016b03640464056440',
      '158e0100008601000034004001410040016b026a03640464056440',
      '158e0100008601000034004001410040016b026a032b0000640161400464056440'
    ])
  })

  it('advances only on successful complete pages and rejects concurrent navigation', async () => {
    const requests = []
    const pages = pager(pof, greater, 1, undefined, async function * ({ page }) {
      requests.push(page)
      if (page >= 2) return
      yield page
      if (requests.length === 1) throw new Error('terminal')
      if (requests.length === 2) yield 99
    })
    await assert.rejects(pages.previous(), RangeError)
    await assert.rejects(pages.page(2 ** 31), RangeError)
    await assert.rejects(pages.next(AbortSignal.abort()), { name: 'AbortError' })
    const first = assert.rejects(pages.next(), /terminal/)
    await assert.rejects(pages.next(), /already active/)
    await first
    await assert.rejects(pages.next(), /exceeded/)
    assert.deepEqual(await pages.next(), [0])
    assert.deepEqual(await pages.next(), [1])
    assert.deepEqual(await pages.next(), [])
    assert.deepEqual(await pages.next(), [])
    assert.deepEqual(await pages.previous(), [1])
    assert.deepEqual(requests, [0, 0, 0, 1, 2, 1])
  })
})
