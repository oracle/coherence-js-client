/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter, on, once } = require('node:events')
const { describe, it } = require('mocha')
const { event, Extractors, Filters, Processors, CacheEventFilter, ConditionalExtractor, EventOrigin,
  ValueChangeEventFilter, SemiLiteEventFilter, PriorityFilter, PriorityProcessor } = require('../../lib')
const { run } = require('../view/scenarios')
const { observe } = require('../query-recorder')

async function controls ({ cache, source }) {
  const id = Extractors.identity()
  const gt = Filters.greater(id, 10)
  const opts = { executionTimeout: -1, requestTimeout: 5000, schedulingPriority: 1 }
  const initial = new Map([['a', 1], ['b', 11], ['c', 12]])
  const keys = async predicate => (await Array.fromAsync(cache.streamKeys(predicate))).sort()
  await source.setAll(initial)
  assert.deepEqual(await keys(new PriorityFilter(gt, opts)), ['b', 'c'])
  assert.equal(await cache.invoke('c', new PriorityProcessor(Processors.extract(id), opts)), 12)
  const recorder = cache.session.getCache(cache.name, 'json')
  const native = recorder === cache ? undefined : { cache, predicate: gt }
  for (const forward of [false, true]) {
    await source.setAll(initial)
    const index = new ConditionalExtractor(gt, id, forward)
    await cache.addIndex(index, true)
    try {
      for (const expected of [['b', 'c'], ['a', 'b']]) {
        // A partial index is ordered but still requires a residual scan.
        assert.deepEqual(await observe(recorder, gt, '', 'ordered', 3, native),
          { retained: 3, scanned: 3, scanMatches: 2 })
        assert.deepEqual(await keys(gt), expected)
        await source.setAll(new Map([['a', 13], ['c', 2]]))
      }
    } finally { await cache.removeIndex(index) }
    await observe(recorder, gt, '', 'none', 3, native)
    assert.deepEqual(await keys(gt), ['a', 'b'])
  }
}

async function events ({ cache, source }) {
  const signal = AbortSignal.timeout(15000)
  const emitter = new EventEmitter()
  const listeners = new Map()
  const rows = on(emitter, 'row', { signal })
  async function watch (label, selector) {
    const listener = new event.MapListener()
    for (const type of Object.values(event.MapEventType)) listener.on(type, row => emitter.emit('row', label, row))
    await cache.addMapListener(listener, selector, false)
    listeners.set(label, () => cache.removeMapListener(listener, selector))
    return listener
  }
  const pof = cache.getRequestFactory().serializer.format === 'pof'
  async function update (old, value, labels) {
    const pending = new Set(['key', ...labels])
    if (pof) pending.add('semi')
    await source.set('k', value)
    while (pending.size) {
      const { value: [name, row] } = await rows.next()
      assert.ok(pending.delete(name), 'Unexpected callback ' + name)
      assert.equal(row.newValue, value)
      assert.equal(row.oldValue, name === 'semi' ? null : old)
    }
  }
  try {
    await source.set('k', 'aa')
    const changed = new ValueChangeEventFilter(Extractors.extract('length()'))
    await watch('change', changed)
    await watch('shared', changed)
    await watch('natural', new CacheEventFilter(4, null, EventOrigin.Natural))
    await watch('synthetic', new CacheEventFilter(4, null, EventOrigin.Synthetic))
    const key = await watch('key', 'k')
    if (pof) await watch('semi', new SemiLiteEventFilter(2))
    await update('aa', 'bb', [])
    await update('bb', 'ccc', ['change', 'shared'])
    await listeners.get('shared')()
    listeners.delete('shared')
    const ready = once(key, event.ListenerLifecycleEvent.READY, { signal })
    const stream = await cache.mapEventsHandler.ensureStream()
    stream.cancel()
    await ready
    await update('ccc', 'dddd', ['change'])
    await listeners.get('key')()
    listeners.delete('key')
    await source.delete('k')
    const natural = (await rows.next()).value
    assert.equal(natural[0], 'natural')
    assert.equal(natural[1].synthetic, false)
    await source.set('k', 'ttl', 350)
    const expired = (await rows.next()).value
    assert.equal(expired[0], 'synthetic')
    assert.equal(expired[1].synthetic, true)
  } finally {
    for (const remove of listeners.values()) await remove()
    await rows.return()
  }
}

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    describe(format + ' controls on ' + storage + ' storage', function () {
      this.timeout(22000)
      it('schedules tasks and removes the conditional index', () => run(format, storage, controls))
      it('restores value-change and origin selectors', () => run(format, storage, events))
    })
  }
}
