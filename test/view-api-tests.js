/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

'use strict'

const assert = require('node:assert/strict')
const { getEventListeners, once } = require('node:events')
const { setImmediate: tick } = require('node:timers/promises')
const { describe, it } = require('mocha')
const { event, Filters, pof } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { fixture, json } = require('./view/fixture')

const all = Filters.always()
const { RESET } = event.ListenerLifecycleEvent
const { TRUNCATED } = event.MapLifecycleEvent
const sizeOf = row => row.identity.length + row.valueBytes.length

describe('Public read-only continuous query cache', () => {
  it('waits for the initial repair, exposes only local reads and owns both sides of every row', async () => {
    const { cache, row, dirty, queries } = fixture()
    const key = { id: 1 }
    const value = { nested: [2] }
    const result = row(key, value)
    cache.read = pass => {
      if (pass === 1) {
        dirty(key)
        return [row(key, { nested: [1] })]
      }
      return [result]
    }
    const view = await cache.view(all)
    assert.equal(view.ready, true)
    assert.equal(view.state, 'ready')
    assert.equal(view.size, 1)
    assert.equal(Object.isFrozen(view), true)
    for (const method of ['set', 'delete', 'clear', 'destroy', 'truncate', 'emit', 'cache', 'worker']) {
      assert.equal(method in view, false)
    }
    assert.throws(() => { view.size = 0 }, TypeError)
    assert.throws(() => { view.metrics.residentBytes = 0 }, TypeError)
    result.valueBytes.fill(0)
    view.get(key).nested.push(4)
    const [[found, copy]] = await Array.fromAsync(view)
    found.id = 4
    copy.nested[0] = 5
    assert.equal(view.has(key), true)
    assert.deepEqual(view.get(key), value)
    assert.deepEqual(await Array.fromAsync(view.entries()), [[key, value]])
    assert.equal(queries.length, 2)
    await Promise.all([view.close(), view.close()])
    assert.equal(view.state, 'closed')
    assert.throws(() => view.has(key), /closed/)
    assert.equal(cache.listener, undefined)
  })

  it('distinguishes missing, null, falsy and typed POF keys and copies octets', async () => {
    const { cache, row } = fixture(new PofContext())
    cache.read = () => [row(true, null), row(1, false), row(1n, 0), row('data', Buffer.of(3, 4))]
    const view = await cache.view(all)
    assert.equal(view.get(false), undefined)
    assert.equal(view.has(false), false)
    assert.equal(view.has(true), true)
    assert.equal(view.get(true), null)
    assert.equal(view.get(1), false)
    assert.equal(view.get(1n), 0)
    view.get('data').fill(0)
    assert.deepEqual(view.get('data'), Buffer.of(3, 4))
    await view.close()
  })

  it('reports only committed bytes and discards an answer dirtied again during chunk two', () =>
    checkChunks(json, i => i))

  it('retains committed POF values and bytes when a typed key changes during chunk two', () =>
    checkChunks(new PofContext(), i => new pof.Int16(i)))

  async function checkChunks (serializer, key) {
    const { cache, row, dirty, queries } = fixture(serializer)
    const before = row(key(0), 12)
    const after = row(key(0), 20000)
    const first = Promise.withResolvers()
    const second = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const finish = Promise.withResolvers()
    cache.read = async function * (pass) {
      if (pass === 1) yield before
      if (pass === 2) yield row(key(0), 1200)
      if (pass === 3) {
        first.resolve()
        await resume.promise
      }
      if (pass === 4) {
        second.resolve()
        await finish.promise
        yield after
      }
    }
    const view = await cache.view(all, { maxDirtyKeys: 257 })
    const initial = view.metrics
    assert.deepEqual(initial, {
      state: 'ready', residentEntries: 1, residentBytes: sizeOf(before),
      pendingKeys: 0, resyncCount: 0, lastCause: undefined
    })
    for (let i = 0; i < 257; i++) dirty(key(i))
    await first.promise
    dirty(key(0))
    assert.deepEqual(view.metrics, { ...initial, pendingKeys: 257 })
    resume.resolve()
    await second.promise
    assert.equal(view.get(key(0)), 12)
    assert.deepEqual(view.metrics, { ...initial, pendingKeys: 1 })
    finish.resolve()
    await tick()
    assert.deepEqual(view.metrics, { ...initial, residentBytes: sizeOf(after) })
    assert.equal(view.get(key(0)), 20000)
    assert.deepEqual(queries.map(q => q.keys?.size), [undefined, 256, 1, 1])
    assert.deepEqual(queries[2].keys, new Set([key(256)]))
    assert.deepEqual(queries[3].keys, new Set([key(0)]))
    await view.close()
  }

  it('fences iteration across resets, rejects all unsynchronized reads and signals recovery', async () => {
    const { cache, row } = fixture()
    cache.read = pass => [row('a', pass), row('b', pass)]
    const view = await cache.view(all)
    const states = []
    const listener = metrics => states.push(metrics.state)
    view.on('state', listener)
    const reset = once(view, 'reset')
    const cursor = view.entries()
    const delayed = view[Symbol.asyncIterator]()
    assert.deepEqual((await cursor.next()).value, ['a', 1])
    cache.internalEmitter.emit(RESET)
    for (const read of [() => view.size, () => view.get('a'), () => view.has('b'), () => view.entries()]) {
      assert.throws(read, /not synchronized/)
    }
    const [metrics] = await reset
    assert.deepEqual(metrics, {
      state: 'recovering', residentEntries: 0, residentBytes: 0,
      pendingKeys: 0, resyncCount: 0, lastCause: 'listener-reset'
    })
    await view.whenReady()
    await assert.rejects(cursor.next(), /invalidated/)
    await assert.rejects(delayed.next(), /invalidated/)
    assert.equal(view.get('b'), 2)
    assert.equal(view.metrics.resyncCount, 1)
    assert.equal(view.metrics.lastCause, 'listener-reset')
    cache.internalEmitter.emit(TRUNCATED)
    await view.whenReady()
    assert.equal(view.metrics.resyncCount, 2)
    assert.equal(view.metrics.lastCause, 'truncate')
    view.off('state', listener)
    await view.close()
    assert.deepEqual(states, ['recovering', 'ready', 'recovering', 'ready'])
  })

  it('keeps a stable iteration during ordinary updates and rejects further advances on close', async () => {
    const { cache, row, dirty } = fixture()
    cache.read = pass => pass === 1 ? [row(0, 1), row(1, 1)] : [row(1, 2)]
    const view = await cache.view(all)
    const cursor = view.entries()
    await cursor.next()
    dirty(1)
    await tick()
    await tick()
    assert.equal(view.get(1), 2)
    assert.deepEqual((await cursor.next()).value, [1, 1])
    await view.close()
    await assert.rejects(cursor.next(), /closed/)
  })

  it('closes on abort before, during and after load, including during recovery', async () => {
    const { cache, row } = fixture()
    await assert.rejects(cache.view(all, { signal: AbortSignal.abort() }), /abort/i)
    const entered = Promise.withResolvers()
    const loading = new AbortController()
    cache.read = async function * (pass, signal) {
      entered.resolve()
      await once(signal, 'abort')
      yield row('late', 1)
    }
    const opening = cache.view(all, { signal: loading.signal })
    await entered.promise
    loading.abort(new Error('cancelled load'))
    await assert.rejects(opening, /cancelled load/)
    assert.equal(cache.listener, undefined)
    cache.read = () => []
    for (const recover of [false, true]) {
      const controller = new AbortController()
      const view = await cache.view(all, { signal: controller.signal })
      if (recover) cache.internalEmitter.emit(RESET)
      const pending = recover && assert.rejects(view.whenReady(), /stop/)
      controller.abort(new Error('stop'))
      await pending
      assert.equal(view.state, 'closed')
      await assert.rejects(view.whenReady(), /stop/)
      await view.close()
      assert.equal(cache.listener, undefined)
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    }
  })

  it('distinguishes recoverable overload from terminal capacity and counts only successful reloads', async () => {
    const { cache, row, dirty } = fixture()
    cache.read = pass => pass <= 2 ? [row('a', pass)] : [row('b', pass)]
    const view = await cache.view(all, { maxDirtyKeys: 1, maxEntries: 1 })
    dirty('a')
    dirty('b')
    assert.equal(view.metrics.lastCause, 'overload')
    await view.whenReady()
    const failed = once(view, 'state')
    dirty('b')
    const [metrics] = await failed
    assert.equal(metrics.state, 'failed')
    assert.equal(metrics.residentEntries, 0)
    assert.equal(metrics.resyncCount, 1)
    assert.equal(metrics.lastCause, 'capacity')
    await assert.rejects(view.whenReady(), /entry limit/)
    await view.close()
  })
})
