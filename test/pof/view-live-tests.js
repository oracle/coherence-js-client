/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { describe, it } = require('mocha')
const { Filters } = require('../../lib')
const { run, concurrent, scores, fresh } = require('../view/scenarios')
const { matches, recover, lifecycle } = require('../view/recovery')
const { events, masks } = require('./manifest')(readFileSync(process.env.S1_MANIFEST)).view

// Pause the first snapshot after reading its rows but before reporting EOF.
// A second session changes membership, so publication must await repair.
async function paused (cache, predicate, write) {
  const entries = cache.streamEntries.bind(cache)
  const queries = []
  cache.streamEntries = async function * (filter, signal) {
    queries.push(filter.keys)
    yield * entries(filter, signal)
    if (queries.length === 1) await write()
  }
  const view = await cache.bootstrapView(predicate)
  try {
    const image = new Map(view.entries())
    assert.deepEqual(image, await fresh(cache, predicate))
    return { image, queries }
  } finally {
    await view.close()
  }
}

async function transition (source, expect, { old: before, new: after, action }, check = async () => {}) {
  if (before !== null) {
    await source.set('k', before)
    if (before > 10) await expect('k', 1, before)
    await check()
  }
  if (after === null) await source.delete('k')
  else await source.set('k', after)
  if (action === 'remove') await expect('k', after === null ? 3 : 2)
  if (action === 'upsert') {
    const change = await expect('k', before === null ? 1 : 2, after)
    assert.equal(change.oldValue, before)
  }
  // A stray event in an ignored case fails the marker assertion.
  await check()
  await source.set('k', 31)
  await expect('k', after === null ? 1 : 2, 31)
  await check()
  await source.delete('k')
  await expect('k', 3)
  await check()
}

async function live ({ cache, source, expect }) {
  const view = cache.createView(scores)
  try {
    await view.whenReady()
    for (const scenario of events) await transition(source, expect, scenario, () => matches(view, cache))
    await source.set('ttl', 12, 500)
    await expect('ttl', 1, 12)
    await matches(view, cache)
    await expect('ttl', 3)
    await matches(view, cache)
  } finally {
    await view.close()
  }
}

async function transitions ({ cache, source, expect, masks: subscriptions }) {
  const { image, queries } = await paused(cache, scores, async () => {
    assert.deepEqual(subscriptions, [[masks.remove, true], [masks.upsert, false]])
    for (const scenario of events) await transition(source, expect, scenario)
  })
  assert.deepEqual(queries, [undefined, new Set(['k'])])
  assert.equal(image.size, 0)
}

async function presence ({ cache, source, expect }) {
  const values = new Map([[true, null], [1, false], ['<zero>🥁', 0]])
  await source.set('stable', 11)
  const { image, queries } = await paused(cache, Filters.always(), async () => {
    for (const [key, value] of values) {
      await source.set(key, value)
      await expect(key, 1, value)
    }
    await source.set('ttl', 12, 500)
    await expect('ttl', 1, 12)
    await expect('ttl', 3)
  })
  assert.deepEqual(queries, [undefined, new Set([...values.keys(), 'ttl'])])
  assert.deepEqual(image, new Map([...values, ['stable', 11]]))
}

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    describe(format + ' v0 filtered view on ' + storage + ' storage', function () {
      this.timeout(30000)
      it('preserves concurrent writes across both ACKs and stale reads', () => run(format, storage, concurrent))
      it('checks the eight Java S3 transitions with same-key barriers', () => run(format, storage, transitions))
      it('preserves null, false and zero and removes expired keys', () => run(format, storage, presence))
      it('maintains the live image across all eight S3 transitions and expiry', () => run(format, storage, live))
      it('repairs three real stream gaps and a truncate', () => run(format, storage, recover))
      it('isolates shared listeners and retires destroyed or released views', () => lifecycle(format, storage))
    })
  }
}
