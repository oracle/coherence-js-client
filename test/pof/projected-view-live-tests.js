/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { readFileSync } = require('node:fs')
const { setTimeout: delay } = require('node:timers/promises')
const { isDeepStrictEqual } = require('node:util')
const { it } = require('mocha')
const { Filters } = require('../../lib')
const { accountType, Account } = require('./account')
const { run, scores, fresh } = require('../view/scenarios')
const { duringGap } = require('../view/recovery')
const { events, masks } = require('./manifest')(readFileSync(process.env.S1_MANIFEST)).view

async function until (check) {
  const end = performance.now() + 5000
  while (!await check() && performance.now() < end) await delay(5)
  assert.ok(await check())
}

async function projectedScores ({ cache, source, masks: subscriptions }) {
  const project = value => value === 12 ? null : 'score-' + value
  const seed = new Map()
  for (const [index, { old }] of events.entries()) {
    if (old !== null) seed.set(String(index), old)
  }
  await source.setAll(seed)
  const view = await cache.projectedView(scores, project)
  const verify = async () => {
    const original = await fresh(source, scores)
    const expected = new Map([...original].map(([k, v]) => [k, project(v)]))
    await until(async () => !view.metrics.pendingKeys && isDeepStrictEqual(new Map(await Array.fromAsync(view)), expected))
    assert.equal(view.size, expected.size)
  }
  try {
    assert.deepEqual(subscriptions, [[masks.remove, true], [masks.upsert, false]])
    await verify()
    for (const [index, { new: value }] of events.entries()) {
      if (value === null) await source.delete(String(index))
      else await source.set(String(index), value)
    }
    await verify()
    const within = String(events.findIndex(row => row.old > 10 && row.new > 10))
    assert.equal(view.has(within), true)
    assert.equal(view.get(within), null)
    assert.equal(view.metrics.resyncCount, 0)
    const cursor = view.entries()
    await cursor.next()
    await duringGap(cache, view, async () => {
      await assert.rejects(cursor.next(), /invalidated/)
      await source.set(within, 33)
      await source.set('missed', 15)
    })
    assert.equal(view.get(within), 'score-33')
    assert.equal(view.get('missed'), 'score-15')
    assert.equal(view.metrics.resyncCount, 1)
    await verify()
    await source.set('ttl', 14, 1000)
    await until(() => view.get('ttl') === 'score-14')
    await until(() => view.get('ttl') === undefined)
    await verify()
  } finally {
    await view.close()
  }
}

async function failedRepair ({ cache, source }) {
  await source.clear()
  await source.set('k', 16)
  const view = await cache.projectedView(scores, value => {
    if (value === 99) throw new Error('invalid score')
    return value * 2
  })
  try {
    assert.equal(view.get('k'), 32)
    const reset = once(view, 'reset')
    await source.set('k', 99)
    const [metrics] = await reset
    assert.equal(metrics.lastCause, 'projection')
    assert.equal(metrics.residentEntries, 0)
    assert.throws(() => view.get('k'), /not synchronized/)
    await source.set('k', 20)
    await view.whenReady()
    assert.equal(view.metrics.resyncCount, 1)
    assert.equal(view.get('k'), 40)
  } finally {
    await view.close()
  }
}

async function accounts ({ cache, source }) {
  await source.clear()
  const pof = cache.serializer.format === 'pof'
  const owner = 'x'.repeat(4096)
  const balance = pof ? 9007199254740993n : 42
  const record = pof ? new Account(owner, balance, 'EUR') : { '@class': 'account', owner, balance, currency: 'EUR' }
  const key = pof ? 1n : 'account'
  await source.set(key, record)
  await source.set(1, null)
  const all = Filters.present()
  const keys = await cache.keyView(all)
  const view = await cache.projectedView(all, value => value === null ? 'stored-null' : value.balance, { maxBytes: 512 })
  try {
    assert.equal(view.size, 2)
    assert.equal(view.get(key), balance)
    assert.equal(view.get(1), 'stored-null')
    assert.ok(view.metrics.residentBytes < 512)
    await source.set(key, null)
    await until(() => view.get(key) === 'stored-null')
    await view.close()
    await source.delete(key)
    await until(() => !keys.has(key))
    assert.equal(keys.has(1), true)
  } finally {
    await Promise.all([view.close(), keys.close()])
  }
}

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    it('maintains local projections on ' + format + ' to ' + storage, async function () {
      this.timeout(30000)
      await run(format, storage, async context => {
        await projectedScores(context)
        await failedRepair(context)
        await accounts(context)
      }, [accountType])
    })
  }
}
