/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { describe, it } = require('mocha')
const { Extractors, Filters } = require('../../lib')
const { run } = require('../view/scenarios')
const { duringGap } = require('../view/recovery')

async function until (check) {
  const end = performance.now() + 5500
  while (!check() && performance.now() < end) await delay(10)
  assert.ok(check())
}

async function extracted ({ cache, source }) {
  const peer = source.session.getCache(source.name, 'json')
  const base = 2 ** 32
  const put = (key, owner, n) => peer.set(key, { '@class': 'account', owner, balance: base + n, currency: 'EUR' })
  await put('a', 'Ada', 1)
  await put('b', 'Bob', -1)
  await put('n', null, 2)
  const pof = cache.getRequestFactory().serializer.format === 'pof'
  const predicate = Filters.greater('balance', pof ? BigInt(base) : base)
  // No Account binding on the POF reader. Source data must remain on the server.
  const property = Extractors.extract('owner')
  const view = await cache.extractedView(predicate, property, { timeoutMillis: 7000 })
  try {
    property.name = 'balance'
    const index = view.index()
    assert.deepEqual(view.select((key, value) => value === 'Ada'), [['a', 'Ada']])
    assert.deepEqual(index.keys(null), ['n'])
    assert.equal(view.get('b'), undefined)
    await put('a', 'Anna', 2)
    await until(() => view.get('a') === 'Anna')
    await put('n', 'Eve', 3)
    await until(() => view.get('n') === 'Eve')
    await put('b', 'Bea', 2)
    await until(() => view.get('b') === 'Bea')
    assert.deepEqual(index.rangeKeys('Anna', 'Eve', false, true), ['b', 'n'])
    await put('a', 'Anna', -1)
    await until(() => !view.has('a'))
    await put('n', null, 4)
    await until(() => view.get('n') === null)
    assert.equal(view.metrics.resyncCount, 0)
    await duringGap(cache, view, () => put('b', 'Zoe', 3))
    assert.equal(index.closed, true)
    assert.equal(view.get('b'), 'Zoe')
    assert.equal(view.get('n'), null)
    await peer.delete('b')
    await until(() => !view.has('b'))
  } finally { await view.close() }
}

async function guarded ({ cache, source }) {
  await source.set('outside', 42)
  const predicate = Filters.equal(Extractors.key(), 'inside')
  const view = await cache.writableView(predicate)
  try {
    predicate.value = 'outside'
    assert.equal(await view.set('outside', 17), false)
    assert.equal(await view.delete('outside'), false)
    assert.equal(await source.get('outside'), 42)
    assert.equal(await view.set('inside', 0), true)
    assert.equal(await source.get('inside'), 0)
    await until(() => view.get('inside') === 0)
    assert.equal(await view.set('inside', 99), true)
    assert.equal(await source.get('inside'), 99)
    await until(() => view.get('inside') === 99)
    assert.equal(await view.delete('inside'), true)
    assert.equal(await view.delete('inside'), false)
    await until(() => !view.has('inside'))
  } finally { await view.close() }
  await assert.rejects(view.set('inside', 1), /closed/)
  assert.equal(await source.has('inside'), false)
}

async function selection ({ cache, source }) {
  await source.setAll(new Map([['k', 2], ['l', 2], ['m', 5], ['n', 1]]))
  const all = Filters.always()
  const keys = await cache.keyView(all)
  const values = await cache.view(all)
  const projected = await cache.projectedView(all, value => value === 1 ? null : value)
  try {
    assert.deepEqual(keys.select(k => k === 'n'), ['n'])
    assert.deepEqual(values.select((k, v) => v > 2), [['m', 5]])
    assert.deepEqual(projected.select((k, v) => v === null), [['n', null]])
    const index = projected.index()
    assert.deepEqual(new Set(index.rangeKeys(2, 2)), new Set(['k', 'l']))
    assert.deepEqual(index.rangeKeys(2, null, false), ['m'])
    await source.set('l', 3)
    await until(() => projected.get('l') === 3)
    assert.deepEqual(index.rangeKeys(), ['k', 'l', 'm'])
    await source.delete('k')
    await until(() => !projected.has('k'))
    assert.deepEqual(index.rangeKeys(0, 5, true, false), ['l'])
  } finally { await Promise.all([keys.close(), values.close(), projected.close()]) }
}

for (const format of ['json', 'pof']) {
  for (const store of ['pof', 'java']) {
    describe(format + ' view controls on ' + store, function () {
      this.timeout(18000)
      it('selects local rows and maintains ordered buckets', () => run(format, store, selection))
      it('extracts on the server through repairs and recovery', () => run(format, store, extracted))
      it('guards writes atomically with the frozen key predicate', () => run(format, store, guarded))
    })
  }
}
