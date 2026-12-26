/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { once, getEventListeners } = require('node:events')
const { setImmediate: tick } = require('node:timers/promises')
const { describe, it } = require('mocha')
const { event, Filters } = require('../lib')
const { ViewCapacityError, ViewOverloadError } = require('../lib/view-generation')
const { fixture, json } = require('./view/fixture')

const all = Filters.always()
const { TRUNCATED, RELEASED, DESTROYED } = event.MapLifecycleEvent
const { RESET } = event.ListenerLifecycleEvent

async function settled (view, cache) {
  await view.close()
  assert.equal(view.ready, false)
  assert.equal(cache.listener, undefined)
  assert.deepEqual(cache.internalEmitter.eventNames(), [])
  assert.equal(getEventListeners(view.signal, 'abort').length, 0)
}

describe('Live filtered view recovery', function () {
  this.timeout(6000)

  it('coalesces delayed duplicate events and drains arrivals during the read in a second query', async () => {
    const { cache, dirty, queries, row } = fixture()
    const entered = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const final = Promise.withResolvers()
    cache.read = async function * (pass) {
      if (pass === 1) yield row('a', 10)
      if (pass === 2) {
        yield row('a', 12)
        entered.resolve()
        await resume.promise
      }
      if (pass === 3) {
        yield row('a', 21)
        final.resolve()
      }
      if (pass === 4) yield row('a', 21)
    }
    const view = cache.createView(all)
    await view.whenReady()
    for (let i = 0; i < 100; i++) dirty('a')
    await entered.promise
    assert.deepEqual([...view.entries()], [['a', 10]])
    dirty('a')
    dirty('gone')
    await tick()
    assert.equal(queries.length, 2)
    resume.resolve()
    await final.promise
    await tick()
    assert.deepEqual([...view.entries()], [['a', 21]])
    // A late event with an invalid value must cause a read, never a replay.
    dirty('a')
    await tick()
    await tick()
    assert.deepEqual(queries.map(q => q.keys), [undefined, new Set(['a']), new Set(['a', 'gone']), new Set(['a'])])
    assert.deepEqual([...view.entries()], [['a', 21]])
    await settled(view, cache)
  })

  it('discards every staged chunk if the final RPC fails and waits for a complete new snapshot', async () => {
    const { cache, queries, selectors, dirty, row } = fixture()
    const partial = Promise.withResolvers()
    const fail = Promise.withResolvers()
    const retry = Promise.withResolvers()
    const finish = Promise.withResolvers()
    cache.read = async function * (pass) {
      if (pass === 1) yield row(0, 11)
      if (pass === 2) yield row(0, 22)
      if (pass === 3) {
        yield row(256, 24)
        partial.resolve()
        await fail.promise
        throw new Error('interrupted')
      }
      if (pass === 4) {
        yield row(0, 33)
        retry.resolve()
        await finish.promise
        yield row(256, 44)
      }
    }
    const view = cache.createView(all)
    await view.whenReady()
    for (let i = 0; i < 257; i++) dirty(i)
    await partial.promise
    assert.deepEqual([...view.entries()], [[0, 11]])
    fail.resolve()
    await retry.promise
    assert.throws(() => view.entries(), /not synchronized/)
    assert.deepEqual(queries.map(q => q.keys?.size), [undefined, 256, 1, undefined])
    assert.deepEqual(selectors.map(s => s.mask), [20, 41, 20, 41])
    const ready = view.whenReady()
    assert.equal(view.whenReady(), ready)
    finish.resolve()
    await ready
    assert.deepEqual([...view.entries()], [[0, 33], [256, 44]])
    await settled(view, cache)
  })

  it('retires on a gap and ignores stale rows and callbacks after truncate during resync', async () => {
    const { cache, queries, row } = fixture()
    const partial = Promise.withResolvers()
    const predicate = Filters.greater('score', 10)
    cache.read = async function * (pass, signal) {
      yield row('a', pass)
      if (pass === 2) {
        partial.resolve(signal)
        await once(signal, 'abort')
        yield row('late', 8)
      }
    }
    const view = cache.createView(predicate)
    await view.whenReady()
    predicate.value = 55
    const old = cache.listener
    const cursor = view.entries()
    cache.internalEmitter.emit(RESET)
    assert.throws(() => cursor.next(), /invalidated/)
    assert.throws(() => view.entries(), /not synchronized/)
    const signal = await partial.promise
    cache.internalEmitter.emit(TRUNCATED)
    assert.equal(signal.aborted, true)
    await view.whenReady()
    old.emit('update', {})
    await tick()
    assert.equal(old.listenerCount('update'), 0)
    assert.deepEqual(queries.map(q => json.deserialize(json.serialize(q)).value), [10, 10, 10])
    assert.deepEqual([...view.entries()], [['a', 3]])
    await settled(view, cache)
  })

  it('reloads after dirty-key overflow and a partial snapshot error', async () => {
    const { cache, row, dirty, queries } = fixture()
    cache.read = function * (pass) {
      yield row('k', pass)
      if (pass === 2) throw new Error('incomplete snapshot')
    }
    const view = cache.createView(all, { maxDirtyKeys: 1 })
    await view.whenReady()
    dirty('a')
    dirty('b')
    assert.equal(view.ready, false)
    await view.whenReady()
    assert.deepEqual(queries.map(q => q.keys), [undefined, undefined, undefined])
    assert.deepEqual([...view.entries()], [['k', 3]])
    await settled(view, cache)
  })

  it('fails explicitly on resident byte or entry capacity without eviction or retries', async () => {
    for (const limits of [{ maxEntries: 1 }, { maxBytes: 100 }]) {
      const { cache, row, dirty, queries } = fixture()
      cache.read = pass => pass === 1 ? [row('a', 12)] : [row('b', 'B'.repeat(101))]
      const view = cache.createView(all, limits)
      await view.whenReady()
      dirty('b')
      await view.worker
      await assert.rejects(view.whenReady(), ViewCapacityError)
      assert.throws(() => view.entries(), ViewCapacityError)
      assert.equal(queries.length, 2)
      await settled(view, cache)
    }
  })

  it('bounds hot-key churn even for a continuously resolving reader', async () => {
    const { cache, row, dirty, queries } = fixture()
    cache.read = pass => {
      if (pass > 1) dirty('hot')
      return [row('hot', pass)]
    }
    const view = cache.createView(all)
    await view.whenReady()
    dirty('hot')
    await view.worker
    await assert.rejects(view.whenReady(), ViewOverloadError)
    assert.equal(queries.filter(q => !q.keys).length, 6)
    assert.equal(queries.length, 6 * 65)
    await settled(view, cache)
  })

  it('terminates an oversized initial image without a second attempt', async () => {
    const { cache, row, queries } = fixture()
    cache.read = () => [row('a', 11), row('b', 12)]
    const view = cache.createView(all, { maxEntries: 1 })
    await assert.rejects(view.whenReady(), ViewCapacityError)
    await settled(view, cache)
    assert.equal(queries.length, 1)
  })

  it('uses one deadline for a retry sequence and cancels pending backoff', async () => {
    const { cache, queries } = fixture()
    cache.read = () => { throw new Error('proxy offline') }
    const view = cache.createView(all, { timeoutMillis: 50 })
    await assert.rejects(view.whenReady(), /timed out/)
    await settled(view, cache)
    assert.equal(queries.length, 1)
  })

  it('uses optional periodic synchronization to repair silent drift', async () => {
    const { cache, row, selectors } = fixture()
    const verify = Promise.withResolvers()
    cache.read = pass => {
      if (pass === 2) verify.resolve()
      return [row('changed', pass)]
    }
    const view = cache.createView(all, { verifyIntervalMillis: 30 })
    await view.whenReady()
    assert.deepEqual([...view.entries()], [['changed', 1]])
    await verify.promise
    await view.whenReady()
    assert.deepEqual([...view.entries()], [['changed', 2]])
    assert.equal(selectors.length, 4)
    await settled(view, cache)
  })

  for (const cause of ['abort', 'close', RELEASED, DESTROYED]) {
    it('cancels a loading generation on ' + cause + ' and detaches all listeners', async () => {
      const { cache, row, queries } = fixture()
      const started = Promise.withResolvers()
      const controller = new AbortController()
      cache.read = async function * (_, signal) {
        yield row('first', 12)
        started.resolve(signal)
        await once(signal, 'abort')
        yield row('late', 44)
      }
      const view = cache.createView(all, { signal: controller.signal, verifyIntervalMillis: 50 })
      const rejected = assert.rejects(view.whenReady(), /stop|closed|released|destroyed/)
      const signal = await started.promise
      if (cause === 'close') await view.close()
      else if (cause === 'abort') controller.abort(new Error('stop'))
      else cache.internalEmitter.emit(cause)
      await rejected
      assert.equal(signal.aborted, true)
      await settled(view, cache)
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
      assert.equal(queries.length, 1)
    })
  }
})
