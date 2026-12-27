/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { monitorEventLoopDelay } = require('node:perf_hooks')
const { setTimeout: delay } = require('node:timers/promises')
const { Session } = require('../../lib')
const { scores, fresh } = require('./scenarios')

const rows = 256
const waves = 32
const concurrency = 8

async function measure (reader, writer, local) {
  const name = 'pof-churn-' + randomUUID()
  const cache = reader.getCache(name)
  const source = writer.getCache(name)
  const initial = new Map(Array.from({ length: rows }, (_, i) => [String(i), 11 + i]))
  await source.setAll(initial)
  assert.deepEqual(await fresh(cache, scores), initial)
  const expected = new Map(initial)
  const view = local && await cache.view(scores)
  const histogram = monitorEventLoopDelay({ resolution: 1 })
  const rpc = cache.client.entrySet
  const calls = { restricted: 0, full: 0 }
  // Count actual v0 query RPCs, excluding setup and the final cross-check.
  cache.client.entrySet = function (request, ...args) {
    const predicate = cache.serializer.deserialize(request.getFilter_asU8())
    if (predicate['@class'] === 'filter.InKeySetFilter') calls.restricted++
    else calls.full++
    return rpc.call(this, request, ...args)
  }
  try {
    histogram.enable()
    await delay(10)
    histogram.reset()
    const start = performance.now()
    for (let wave = 0; wave < waves; wave++) {
      await Promise.all(Array.from({ length: concurrency }, async (_, index) => {
        const key = String((wave * concurrency + index) % 64)
        const value = (wave + index) % 3 === 0 ? 1 : 1000 + wave
        if (value > 10) expected.set(key, value)
        else expected.delete(key)
        await source.set(key, value)
        if (local) view.get(key)
        else (await fresh(cache, scores)).get(key)
      }))
    }
    // The local reads are eventual. Include their catch-up cost in this lane.
    if (local) {
      const until = performance.now() + 10000
      while ((view.metrics.pendingKeys || view.size !== expected.size ||
          [...expected].some(([key, value]) => view.get(key) !== value)) && performance.now() < until) {
        await delay(1)
      }
      assert.deepEqual(new Map(await Array.fromAsync(view)), expected)
      assert.equal(view.metrics.resyncCount, 0)
    }
    const elapsed = performance.now() - start
    histogram.disable()
    cache.client.entrySet = rpc
    assert.deepEqual(await fresh(cache, scores), expected)
    if (local) {
      assert.ok(calls.restricted > 0)
      assert.equal(calls.full, 0)
    } else assert.equal(calls.full, waves * concurrency)
    console.log(JSON.stringify({
      node: process.version, mode: local ? 'view' : 'repeated queries', rows, waves, concurrency,
      writes: waves * concurrency, calls, elapsedMillis: Math.round(elapsed),
      eventLoopP99Millis: histogram.percentile(99) / 1e6, eventLoopMaxMillis: histogram.max / 1e6
    }))
  } finally {
    histogram.disable()
    cache.client.entrySet = rpc
    if (local) await view.close()
    await cache.destroy()
  }
}

async function main () {
  const reader = new Session()
  const writer = new Session()
  try {
    for (const local of [false, true]) await measure(reader, writer, local)
  } finally {
    await Promise.all([reader.close(), writer.close()])
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
