/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { it } = require('mocha')
const { ViewCapacityError } = require('../../lib')
const { run, scores, fresh } = require('../view/scenarios')
const { duringGap } = require('../view/recovery')

async function indexedScores ({ cache, source }, second) {
  const first = 1
  function project (n) {
    if (n % 10 === 0) return null
    return n < 20 ? first : second
  }
  for (const [key, score] of [[first, 11], [second, 11], ['other', 21], ['null', 20], ['outside', 1]]) {
    await source.set(key, score)
  }
  cache.addIndex = () => assert.fail('Unexpected server index creation')
  cache.removeIndex = () => assert.fail('Unexpected server index removal')
  const view = await cache.projectedView(scores, project)
  const changes = view.changes({ signal: AbortSignal.timeout(20000) })
  const routes = () => new Set(cache.mapEventsHandler.routes.keys())
  const initial = routes()
  async function next (kind) {
    const { value } = await changes.next()
    assert.equal(value.kind, kind)
    return value
  }
  async function compare (index) {
    const rows = await fresh(source, scores)
    const expected = new Map(Array.from(rows, ([key, n]) => [key, project(n)]))
    const snapshot = new Map(await Array.fromAsync(view))
    assert.deepEqual(snapshot, expected)
    assert.equal(index.residentBytes, view.metrics.residentBytes)
    for (const result of [first, second, null, 'absent']) {
      const keys = [...snapshot].filter(([, value]) => value === result).map(([key]) => key)
      const matches = index.keys(result)
      assert.equal(matches.length, keys.length)
      assert.deepEqual(new Set(matches), new Set(keys))
    }
  }
  async function synchronized (index) {
    for (let i = 0; i < view.size; i++) await next('insert')
    assert.equal((await next('synchronized')).generation, index.generation)
    await compare(index)
  }
  try {
    const index = view.index()
    const small = view.index({ maxBytes: view.metrics.residentBytes })
    await synchronized(index)
    assert.deepEqual(new Set(small.keys(first)), new Set([first, second]))
    await source.set('outside', 12)
    await next('insert')
    await compare(index)
    assert.equal(small.closed, true)
    assert.equal(small.residentBytes, 0)
    assert.throws(() => small.keys(first), ViewCapacityError)
    await source.set(first, 21)
    await next('update')
    await compare(index)
    await source.set(second, 20)
    await next('update')
    await compare(index)
    await source.set('other', 2)
    await next('delete')
    await compare(index)
    await source.delete('null')
    await next('delete')
    await compare(index)
    assert.deepEqual(routes(), initial)
    await duringGap(cache, view, async () => {
      assert.equal((await next('reset')).generation, index.generation)
      assert.equal(index.closed, true)
      assert.throws(() => view.index(), /not synchronized/)
      await source.set('missed', 21)
    })
    assert.throws(() => index.keys(second), /invalidated/)
    const rebuilt = view.index()
    await synchronized(rebuilt)
    await source.set('ttl', 13, 1000)
    assert.equal((await next('insert')).key, 'ttl')
    assert.ok(rebuilt.keys(first).includes('ttl'))
    assert.equal((await next('delete')).key, 'ttl')
    await compare(rebuilt)
    rebuilt.close()
    assert.ok(view.ready)
  } finally {
    await view.close()
  }
}

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    it('indexes projected results on ' + format + ' to ' + storage, async function () {
      this.timeout(30000)
      await run(format, storage, ctx => indexedScores(ctx, format === 'pof' ? 1n : true))
    })
  }
}
