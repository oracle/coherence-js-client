/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const { isDeepStrictEqual } = require('node:util')
const { randomUUID } = require('node:crypto')
const { event, Session, Filters } = require('../../lib')
const { scores, fresh } = require('./scenarios')

async function matches (view, cache, predicate = scores) {
  const expected = await fresh(cache, predicate)
  const deadline = performance.now() + 5000
  while (view.ready && !isDeepStrictEqual(new Map(await Array.fromAsync(view)), expected) && performance.now() < deadline) {
    await delay(5)
  }
  assert.deepEqual(new Map(await Array.fromAsync(view.entries())), expected)
  assert.equal(view.size, expected.size)
  assert.equal(view.metrics.residentEntries, expected.size)
  for (const [key, value] of expected) {
    assert.equal(view.has(key), true)
    assert.deepEqual(view.get(key), value)
  }
}

// Hold the reader's reconnect until the peer has completed its writes.
// The view must load the missed changes from a new snapshot.
async function duringGap (cache, view, write) {
  const stream = await cache.mapEventsHandler.ensureStream()
  const wait = cache.client.waitForReady
  const gate = Promise.withResolvers()
  cache.client.waitForReady = (...args) => gate.promise.then(() => wait.apply(cache.client, args))
  try {
    const reset = once(cache.internalEmitter, event.ListenerLifecycleEvent.RESET)
    stream.cancel()
    await reset
    assert.equal(view.state, 'recovering')
    assert.equal(view.metrics.lastCause, 'listener-reset')
    assert.throws(() => view[Symbol.asyncIterator](), /not synchronized/)
    await write()
  } finally {
    cache.client.waitForReady = wait
    gate.resolve()
  }
  await view.whenReady()
  assert.notEqual(await cache.mapEventsHandler.ensureStream(), stream)
}

async function gap (cache, source, view, cycle) {
  const cursor = view.entries()
  await cursor.next()
  await duringGap(cache, view, async () => {
    await assert.rejects(cursor.next(), /invalidated/)
    await source.set('a', 8)
    await source.set('b', 24 + cycle)
  })
  assert.equal(view.metrics.resyncCount, cycle + 1)
  assert.deepEqual(new Map(await Array.fromAsync(view)), new Map([['b', 24 + cycle]]))
  await matches(view, cache)
}

async function recover ({ cache, source, masks }) {
  const view = await cache.view(scores)
  const resets = []
  view.on('reset', metrics => resets.push(metrics.lastCause))
  try {
    await view.whenReady()
    for (let cycle = 0; cycle < 3; cycle++) {
      await source.set('a', 12)
      await matches(view, cache)
      await source.set('a', 17)
      await matches(view, cache)
      await gap(cache, source, view, cycle)
      await source.delete('b')
      await matches(view, cache)
    }
    assert.deepEqual(masks, new Array(4).fill([[0x14, true], [0x29, false]]).flat())
    await source.set('before', 25)
    await matches(view, cache)
    const truncated = once(cache, event.MapLifecycleEvent.TRUNCATED)
    await source.truncate()
    await truncated
    await view.whenReady()
    assert.deepEqual(await Array.fromAsync(view), [])
    assert.deepEqual(resets, ['listener-reset', 'listener-reset', 'listener-reset', 'truncate'])
    assert.equal(view.metrics.resyncCount, 4)
    await source.set('after', 26)
    await matches(view, cache)
  } finally {
    await view.close()
  }
}

async function lifecycle (format, storage) {
  const subscriber = new Session({ format })
  const writer = new Session({ format })
  const name = storage + '-lifecycle-' + randomUUID()
  try {
    const cache = subscriber.getCache(name)
    const source = writer.getCache(name)
    const publicListener = new event.MapListener()
    const selector = Filters.event(scores, 0x29)
    const [first, second] = await Promise.all([
      cache.view(scores), cache.view(scores), cache.addMapListener(publicListener, selector)
    ])
    await first.close()
    const inserted = once(publicListener, event.MapEventType.INSERT)
    await source.set('a', 21)
    await inserted
    await matches(second, cache)
    assert.throws(() => first.entries(), /closed/)
    await cache.removeMapListener(publicListener, selector)
    const destroyed = once(cache, event.MapLifecycleEvent.DESTROYED)
    await source.destroy()
    await destroyed
    await assert.rejects(second.whenReady(), /destroyed/)
    await second.close()
    const replacement = subscriber.getCache(name)
    const next = await replacement.view(scores)
    assert.deepEqual(await Array.fromAsync(next), [])
    await writer.getCache(name).set('b', 23)
    await matches(next, replacement)
    assert.throws(() => second.entries(), /destroyed/)
    // Keep stream cancellation independent of the destroy scenario above.
    // On v0, overlapping remote destroy with proxy cleanup can block the
    // cache service. Leave the disposable fixture empty on session close.
    await writer.getCache(name).delete('b')
    await matches(next, replacement)
    await subscriber.close()
    await assert.rejects(next.whenReady(), /released/)
    await next.close()
    assert.equal(replacement.mapEventsHandler.groups.size, 0)
  } finally {
    await Promise.all([subscriber.close(), writer.close()])
  }
}

module.exports = { duringGap, matches, recover, lifecycle }
