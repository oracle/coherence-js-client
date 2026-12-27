/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { monitorEventLoopDelay } = require('node:perf_hooks')
const { setTimeout: delay } = require('node:timers/promises')
const { isDeepStrictEqual } = require('node:util')
const { Session, event } = require('../../lib')
const { fresh, scores } = require('../view/scenarios')
const { interrupt } = require('./gap')

const rows = 320
const frontLimits = { maxEntries: 16, maxBytes: 512, maxInFlight: 32 }
const viewLimits = { maxEntries: 512, maxBytes: 65536, maxDirtyKeys: 512, timeoutMillis: 15000 }

function track (cache) {
  const calls = { get: 0, getAll: 0, entrySet: 0 }
  for (const method of Object.keys(calls)) {
    const original = cache.client[method].bind(cache.client)
    cache.client[method] = (...args) => {
      calls[method]++
      return original(...args)
    }
  }
  return calls
}

// Compare every row with a fresh server-side predicate after the writer stops.
async function settled (cache, view) {
  const expected = await fresh(cache, scores)
  const deadline = performance.now() + 8000
  while (true) {
    const image = new Map(await Array.fromAsync(view))
    if (!view.metrics.pendingKeys && isDeepStrictEqual(image, expected)) return
    if (performance.now() >= deadline) {
      assert.deepEqual(image, expected)
      assert.fail('View has pending repairs')
    }
    await delay(5)
  }
}

async function exercise (cache, source, report) {
  const listener = new event.MapListener()
  const calls = track(cache)
  const data = new Map(Array.from({ length: rows }, (_, i) => ['k' + i, i + 11]))
  await source.setAll(data)
  await cache.addMapListener(listener)
  const near = await cache.near(frontLimits)
  const view = await cache.view(scores, viewLimits)
  const recoveries = []
  Object.assign(report, { calls, recoveries, listeners: cache.mapEventsHandler.groups.size })
  try {
    assert.equal(view.size, rows)
    assert.deepEqual(new Map(await near.getAll(data.keys())), data)
    assert.equal(calls.getAll, Math.ceil(rows / frontLimits.maxInFlight))
    assert.ok(near.stats.evictions > 0)
    assert.ok(near.stats.residentEntries <= frontLimits.maxEntries)
    assert.ok(near.stats.residentBytes <= frontLimits.maxBytes)
    report.afterScan = near.stats
    assert.ok(report.listeners >= 3)
    await source.set('hot', 12)
    // A same-key marker establishes that the stream caught up with the burst.
    const marker = Promise.withResolvers()
    let updates = 0
    listener.on(event.MapEventType.UPDATE, change => {
      if (change.key !== 'hot') return
      updates++
      if (change.newValue === 99) marker.resolve()
    })
    for (let i = 0; i < 64; i++) await source.set('hot', i)
    await source.set('hot', 99)
    await marker.promise
    report.hotUpdates = updates
    assert.equal(updates, 65)
    await settled(cache, view)
    for (let i = 0; i < 32; i++) assert.equal(await near.get('hot'), 99)
    report.hotReadRpcs = calls.get
    assert.equal(report.hotReadRpcs, 1)
    assert.equal(near.stats.hits, 31)

    for (let i = 1; i <= 3; i++) {
      const started = performance.now()
      const cursor = view.entries()
      await cursor.next()
      const resume = await interrupt(cache, listener)
      try {
        assert.equal(near.stats.residentEntries, 0)
        assert.equal(view.state, 'recovering')
        assert.throws(() => view.entries(), /not synchronized/)
        await assert.rejects(cursor.next(), /invalidated/)
        await source.set('hot', 99 + i)
        await source.delete('k' + i)
      } finally {
        await resume()
      }
      await view.whenReady()
      assert.equal(view.metrics.resyncCount, i)
      assert.equal(view.size, rows + 1 - i)
      assert.equal(view.get('hot'), 99 + i)
      assert.equal(await near.get('hot'), 99 + i)
      assert.equal(calls.get, i + 1)
      assert.ok(view.metrics.residentBytes <= viewLimits.maxBytes)
      recoveries.push({ ms: performance.now() - started, ...view.metrics })
      await settled(cache, view)
    }
    // Check actual predicate exit, re-entry and delete after re-ACK.
    for (const value of [0, 31, null]) {
      const received = once(listener, value === null ? event.MapEventType.DELETE : event.MapEventType.UPDATE)
      if (value === null) await source.delete('hot')
      else await source.set('hot', value)
      assert.equal((await received)[0].key, 'hot')
      assert.equal(await near.get('hot'), value)
      await settled(cache, view)
    }
    assert.ok(near.stats.residentEntries <= frontLimits.maxEntries)
    assert.ok(near.stats.residentBytes <= frontLimits.maxBytes)
    report.near = near.stats
    report.view = view.metrics
  } finally {
    await view.close()
    await near.close()
    await cache.removeMapListener(listener)
  }
  report.remainingListeners = cache.mapEventsHandler.groups.size
  assert.equal(report.remainingListeners, 0)
  assert.equal(cache.mapEventsHandler.routes.size, 0)
  assert.equal(near.stats.residentBytes, 0)
  assert.equal(view.metrics.residentBytes, 0)
  await source.clear()
}

async function run (format, service) {
  const cache = service + '-stress-' + randomUUID()
  const start = performance.now()
  const report = { scenario: 'stress', protocol: 'v0', format, service, cache, rows, frontLimits, viewLimits }
  const lag = monitorEventLoopDelay({ resolution: 10 })
  const reader = new Session({ format })
  const writer = new Session({ format })
  const watchdog = setTimeout(() => {
    console.log(JSON.stringify({ ...report, error: 'Stress deadline exceeded', ms: performance.now() - start }))
    process.exit(1)
  }, 45000)
  lag.enable()
  try {
    await exercise(reader.getCache(cache), writer.getCache(cache), report)
    report.ok = true
  } catch (error) {
    report.error = error.message
    throw error
  } finally {
    await Promise.all([reader.close(), writer.close()])
    clearTimeout(watchdog)
    lag.disable()
    console.log(JSON.stringify({ ...report, ms: performance.now() - start,
      peakRssKiB: process.resourceUsage().maxRSS, maxEventLoopDelayMs: lag.max / 1e6 }))
  }
}

async function main () {
  for (const format of ['json', 'pof']) {
    for (const service of ['pof', 'java']) await run(format, service)
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
