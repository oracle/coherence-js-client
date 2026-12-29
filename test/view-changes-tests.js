/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { getEventListeners } = require('node:events')
const { setImmediate: tick } = require('node:timers/promises')
const { describe, it } = require('mocha')
const { event, Filters } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { fixture, json } = require('./view/fixture')

const all = Filters.always()
const { TRUNCATED } = event.MapLifecycleEvent
const eof = { done: true, value: undefined }

async function expect (stream, kind, fields = {}, generation = 1) {
  const item = await stream.next()
  assert.deepEqual(item, { done: false, value: { kind, generation, ...fields } })
  assert.ok(Object.isFrozen(item.value))
  return item.value
}

async function settle (view) {
  while (view.metrics.pendingKeys) await tick()
}

describe('Committed local view changes', () => {
  it('subscribes lazily, separates absent from null and detaches keys and both values', async () => {
    const { cache, row, dirty, selectors } = fixture()
    const key = { id: 1 }
    let value = 'before'
    cache.read = () => [row(key, value)]
    const view = await cache.view(all)
    const first = view.changes()
    value = null
    dirty(key)
    await settle(view)
    const initial = await expect(first, 'insert', { key, newValue: null })
    initial.key.id++
    await expect(first, 'synchronized')
    const second = view.changes()
    await expect(second, 'insert', { key, newValue: null })
    value = ['now']
    dirty(key)
    const update = { key, oldValue: null, newValue: value }
    const copy = await expect(first, 'update', update)
    copy.newValue.length = 0
    assert.deepEqual(view.get(key), value)
    await expect(second, 'synchronized')
    await expect(second, 'update', update)
    dirty(key)
    await settle(view)
    cache.read = () => []
    dirty(key)
    const removed = await expect(first, 'delete', { key, oldValue: ['now'] })
    removed.oldValue.push('extra')
    await expect(second, 'delete', { key, oldValue: ['now'] })
    assert.equal(selectors.length, 2)
    await view.close()
    assert.deepEqual(await first.next(), eof)
    assert.equal(second.closed, true)
  })

  it('keeps POF key and value widths distinct and coalesces equal result frames', async () => {
    const { cache, row, dirty } = fixture(new PofContext())
    cache.read = pass => pass === 1 ? [row(1, 1), row(1n, 1n)] : [row(1, pass === 2 ? 1 : 1n)]
    const view = await cache.view(all)
    const stream = view.changes()
    await expect(stream, 'insert', { key: 1, newValue: 1 })
    await expect(stream, 'insert', { key: 1n, newValue: 1n })
    await expect(stream, 'synchronized')
    dirty(1)
    await settle(view)
    dirty(1)
    await expect(stream, 'update', { key: 1, oldValue: 1, newValue: 1n })
    await view.close()
  })

  it('counts markers, identity and both frames and discards only the overflowing queue', async () => {
    const { cache, row, dirty } = fixture()
    const a = row('a', 'old')
    const b = row('a', 'new')
    const bytes = a.identity.length + a.valueBytes.length + b.valueBytes.length
    cache.read = pass => [pass === 1 ? a : b]
    const view = await cache.view(all)
    for (const options of [{ maxBytes: -1 }, { maxPending: 0 }, { maxPending: 1.1 }]) {
      assert.throws(() => view.changes(options), /limit/)
    }
    const small = view.changes({ maxPending: 1 })
    await assert.rejects(small.next(), /capacity/)
    assert.ok(small.closed)
    assert.deepEqual(await small.next(), eof)
    const slow = view.changes({ maxBytes: bytes - 1 })
    const exact = view.changes({ maxBytes: bytes })
    for (const stream of [slow, exact]) {
      await expect(stream, 'insert', { key: 'a', newValue: 'old' })
      await expect(stream, 'synchronized')
    }
    const pending = assert.rejects(slow.next(), /capacity/)
    dirty('a')
    await pending
    await expect(exact, 'update', { key: 'a', oldValue: 'old', newValue: 'new' })
    assert.equal(view.get('a'), 'new')
    await view.close()
  })

  it('replaces an unread replay and staged repairs with reset and a clean image', async () => {
    const { cache, row, dirty } = fixture()
    cache.read = pass => {
      if (pass === 1) return [row(1, 11), row(2, 22)]
      if (pass === 2) return [row(1, 33)]
      if (pass === 3) dirty(3)
      return [row(3, pass === 3 ? 14 : 16)]
    }
    const view = await cache.projectedView(all, n => n % 10)
    const stream = view.changes()
    await expect(stream, 'insert', { key: 1, newValue: 1 })
    dirty(1)
    await settle(view)
    cache.internalEmitter.emit(TRUNCATED)
    const late = view.changes()
    const joining = expect(late, 'insert', { key: 3, newValue: 6 }, 2)
    await expect(stream, 'reset')
    await joining
    await expect(stream, 'insert', { key: 3, newValue: 6 }, 2)
    await expect(stream, 'synchronized', {}, 2)
    await expect(late, 'synchronized', {}, 2)
    await view.close()
  })

  it('emits no stale row when a key changes again during a 257-key repair', async () => {
    const { cache, row, dirty } = fixture()
    cache.read = pass => {
      if (pass === 3) {
        dirty(0)
        return [row(256, 55)]
      }
      return [row(0, pass * 10)]
    }
    const view = await cache.view(all)
    const stream = view.changes()
    await expect(stream, 'insert', { key: 0, newValue: 10 })
    await expect(stream, 'synchronized')
    for (let i = 0; i < 257; i++) dirty(i)
    await expect(stream, 'insert', { key: 256, newValue: 55 })
    await expect(stream, 'update', { key: 0, oldValue: 10, newValue: 40 })
    await view.close()
  })

  it('discards the earlier chunk on projection failure and publishes only a fresh replay', async () => {
    const { cache, row, dirty } = fixture()
    cache.read = pass => pass === 3 ? [row(256, -1)] : [row(0, pass)]
    const view = await cache.projectedView(all, n => {
      if (n < 0) throw new Error('invalid')
      return n
    })
    const stream = view.changes()
    await expect(stream, 'insert', { key: 0, newValue: 1 })
    await expect(stream, 'synchronized')
    for (let i = 0; i < 257; i++) dirty(i)
    await expect(stream, 'reset')
    await expect(stream, 'insert', { key: 0, newValue: 4 }, 2)
    await expect(stream, 'synchronized', {}, 2)
    await view.close()
  })

  it('ends a pending read on close, abort or parent termination and rejects concurrent reads', async () => {
    const { cache } = fixture()
    const view = await cache.view(all)
    const unused = view.changes()
    await unused.close()
    assert.deepEqual(await unused.next(), eof)
    const aborted = view.changes({ signal: AbortSignal.abort(new Error('cancelled before start')) })
    await assert.rejects(aborted.next(), /cancelled before start/)
    const early = view.changes()
    const seen = []
    for await (const item of early) {
      seen.push(item.kind)
      if (item.kind === 'synchronized') break
    }
    assert.deepEqual(seen, ['synchronized'])
    assert.equal(early.closed, true)
    for (const stop of ['close', 'return', 'abort', 'parent']) {
      const controller = new AbortController()
      const { signal } = controller
      const stream = view.changes({ signal })
      await expect(stream, 'synchronized')
      const pending = stream.next()
      await assert.rejects(stream.next(), /one pending/)
      if (stop === 'abort') {
        controller.abort(new Error('stop'))
        await assert.rejects(pending, /stop/)
      } else {
        if (stop === 'parent') await view.close()
        else await stream[stop]()
        assert.deepEqual(await pending, eof)
      }
      assert.ok(stream.closed)
      await stream.close()
      assert.deepEqual(await stream.next(), eof)
      assert.equal(getEventListeners(signal, 'abort').length, 0)
    }
  })

  it('discards queued items on view failure and raises the cause once', async () => {
    const { cache, row, dirty } = fixture()
    cache.read = pass => [row(pass, 'text')]
    const view = await cache.view(all, { maxEntries: 1 })
    const stream = view.changes()
    await expect(stream, 'insert', { key: 1, newValue: 'text' })
    dirty(2)
    await settle(view)
    await assert.rejects(stream.next(), /entry limit/)
    assert.equal(stream.closed, true)
    assert.deepEqual(await stream.next(), eof)
    await view.close()
  })

  it('fences synchronous invalidation inside a decoder and isolates reader exceptions', async () => {
    let action
    const codec = Object.create(json)
    codec.deserialize = bytes => {
      const value = json.deserialize(bytes)
      if (value === 'old') action?.()
      return value
    }
    const { cache, row } = fixture(codec)
    cache.read = pass => [row('key', pass === 1 ? 'old' : 'new')]
    const view = await cache.view(all)
    const stream = view.changes()
    const sibling = view.changes()
    action = () => { throw new Error('bad binding') }
    await assert.rejects(stream.next(), /bad binding/)
    assert.equal(stream.closed, true)
    assert.equal(view.ready, true)
    action = () => cache.internalEmitter.emit(TRUNCATED)
    await expect(sibling, 'reset')
    await expect(sibling, 'insert', { key: 'key', newValue: 'new' }, 2)
    await view.close()
  })
})
