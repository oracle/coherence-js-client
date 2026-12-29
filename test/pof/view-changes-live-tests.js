/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { it } = require('mocha')
const { run, scores } = require('../view/scenarios')
const { duringGap } = require('../view/recovery')

// Shared with the Python and Go view contracts. The predicate applies to
// the original score. A multiple of ten has a present null projection.
const lastDigit = value => value % 10 || null

async function localChanges ({ cache, source }) {
  await source.set('a', 11)
  const full = await cache.view(scores)
  const membership = await cache.keyView(scores)
  const projected = await cache.projectedView(scores, lastDigit)
  const views = [full, membership, projected]
  const routes = () => new Set(cache.mapEventsHandler.routes.keys())
  const initial = routes()
  const signal = AbortSignal.timeout(20000)
  const streams = views.map(view => view.changes({ signal }))
  const [rows, keys, results] = streams
  const slow = full.changes({ maxPending: 2 })
  let generation = 1
  async function expect (stream, kind, fields = {}) {
    assert.deepEqual(await stream.next(), { done: false, value: { kind, generation, ...fields } })
  }
  async function marker (kind) {
    for (const stream of streams) await expect(stream, kind)
  }
  async function insert (key, score) {
    await expect(rows, 'insert', { key, newValue: score })
    await expect(keys, 'insert', { key })
    await expect(results, 'insert', { key, newValue: lastDigit(score) })
  }
  async function remove (key, score) {
    await expect(rows, 'delete', { key, oldValue: score })
    await expect(keys, 'delete', { key })
    await expect(results, 'delete', { key, oldValue: lastDigit(score) })
  }
  try {
    await insert('a', 11)
    await marker('synchronized')
    await expect(slow, 'insert', { key: 'a', newValue: 11 })
    await source.set('a', 21)
    await expect(rows, 'update', { key: 'a', oldValue: 11, newValue: 21 })
    await source.set('a', 20)
    await expect(rows, 'update', { key: 'a', oldValue: 21, newValue: 20 })
    await expect(results, 'update', { key: 'a', oldValue: 1, newValue: null })
    await assert.rejects(slow.next(), /capacity/)
    assert.equal(slow.closed, true)
    await source.set('a', 1)
    await remove('a', 20)
    await source.set('a', 13)
    await insert('a', 13)
    assert.deepEqual(routes(), initial)
    await duringGap(cache, full, async () => {
      await marker('reset')
      await source.delete('a')
      await source.set('b', 14)
    })
    generation++
    await insert('b', 14)
    await marker('synchronized')
    const restored = routes()
    await source.delete('b')
    await remove('b', 14)
    await source.set('ttl', 15, 1000)
    await insert('ttl', 15)
    await remove('ttl', 15)
    await Promise.all(streams.map(stream => stream.close()))
    assert.ok(views.every(view => view.ready && view.size === 0))
    assert.deepEqual(routes(), restored)
  } finally {
    await Promise.all(views.map(view => view.close()))
  }
}

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    it('streams local view changes on ' + format + ' to ' + storage, async function () {
      this.timeout(30000)
      await run(format, storage, localChanges)
    })
  }
}
