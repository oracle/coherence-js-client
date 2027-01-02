/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { EventEmitter, on, once } = require('node:events')
const { describe, it } = require('mocha')
const { event, Session } = require('../../lib')

const { READY } = event.ListenerLifecycleEvent

async function observe (reader, writer, storage, run) {
  const name = storage + '-metadata-' + randomUUID()
  const cache = reader.getCache(name)
  const source = writer.getCache(name)
  const delivered = new EventEmitter()
  // Priming can arrive before the subscription is acknowledged.
  const signal = AbortSignal.timeout(20000)
  const events = on(delivered, 'event', { signal })
  function listener (label, options) {
    const user = new event.MapListener(options)
    for (const type of Object.values(event.MapEventType)) {
      user.on(type, change => delivered.emit('event', label, change))
    }
    return user
  }
  async function reconnect (user) {
    const stream = await cache.mapEventsHandler.ensureStream()
    const ready = once(user, READY, { signal })
    stream.cancel()
    await ready
  }
  async function next (id, synthetic, priming) {
    const { value: [label, change] } = await events.next()
    assert.equal(change.id, id)
    assert.equal(change.key, 'k')
    assert.equal(change.synthetic, synthetic)
    assert.equal(change.priming, priming)
    assert.equal(change.expired, reader.options.cacheProtocol === 'v1' ? id === 3 && synthetic : undefined)
    return { label, change }
  }
  try {
    await run({ cache, source, listener, reconnect, next })
  } finally {
    await events.return()
  }
}

async function priming ({ cache, source, listener, reconnect, next }) {
  await source.set('k', 'initial')
  const user = listener('key', { priming: true })
  await cache.addMapListener(user, 'k')
  assert.equal((await next(2, true, true)).change.newValue, 'initial')
  await source.set('k', 'changed')
  assert.equal((await next(2, false, false)).change.newValue, 'changed')
  await reconnect(user)
  assert.equal((await next(2, true, true)).change.newValue, 'changed')
  await source.set('k', 'updated')
  assert.equal((await next(2, false, false)).change.newValue, 'updated')

  const ordinary = listener('ordinary')
  await cache.addMapListener(ordinary, 'k')
  await source.set('k', 'shared')
  // v0 can omit old values on ordinary updates while a key has priming enabled.
  // Once the last priming listener leaves, full delivery must resume.
  const labels = new Set()
  for (let i = 0; i < 2; i++) {
    const { label, change } = await next(2, false, false)
    labels.add(label)
    assert.equal(change.newValue, 'shared')
  }
  assert.deepEqual(labels, new Set(['key', 'ordinary']))
  await cache.removeMapListener(user, 'k')
  await source.set('k', 'ordinary')
  const { label, change } = await next(2, false, false)
  assert.equal(label, 'ordinary')
  assert.equal(change.oldValue, 'shared')
  assert.equal(change.newValue, 'ordinary')
  await cache.removeMapListener(ordinary, 'k')
}

async function targeted ({ cache, source, listener, reconnect, next }) {
  const options = { priming: true, primingMode: 'listener' }
  const ordinary = listener('ordinary'), one = listener('one', options), two = listener('two', options)
  await source.set('k', 41)
  await cache.addMapListener(ordinary, 'k')
  await cache.addMapListener(one, 'k')
  let initial = await next(2, true, true)
  assert.equal(initial.label, 'one'); assert.equal(initial.change.newValue, 41)
  await cache.addMapListener(two, 'k', true)
  initial = await next(2, true, true)
  assert.equal(initial.label, 'two'); assert.equal(initial.change.newValue, 41)
  // Re-adding an existing owner is not a refresh. The next callbacks must all
  // be ordinary full updates, including the lite peer on this shared route.
  await cache.addMapListener(one, 'k')
  async function update (before, after, owners) {
    await source.set('k', after)
    const remaining = new Set(owners)
    while (remaining.size) {
      const { label, change } = await next(2, false, false)
      assert.ok(remaining.delete(label), 'one update per active owner: ' + label)
      assert.equal(change.oldValue, before); assert.equal(change.newValue, after)
    }
  }
  await update(41, 42, ['ordinary', 'one', 'two'])
  await reconnect(one)
  const restored = new Set(['one', 'two'])
  while (restored.size) {
    const { label, change } = await next(2, true, true)
    assert.ok(restored.delete(label)); assert.equal(change.newValue, 42)
  }
  await update(42, 43, ['ordinary', 'one', 'two'])
  await cache.removeMapListener(two, 'k')
  await reconnect(one)
  initial = await next(2, true, true)
  assert.equal(initial.label, 'one'); assert.equal(initial.change.newValue, 43)
  await update(43, 44, ['ordinary', 'one'])
  await cache.removeMapListener(one, 'k')
  await update(44, 45, ['ordinary'])
  await cache.removeMapListener(ordinary, 'k')
}

function deletions (target) {
  return async ({ cache, source, listener, reconnect, next }) => {
    const near = target === null ? await cache.near() : undefined
    const lite = listener('lite')
    const full = listener('full')
    async function expect (id, shared, expiry = false) {
      const pending = new Set(shared ? ['lite', 'full'] : ['lite'])
      while (pending.size) {
        const { label, change } = await next(id, expiry, false)
        assert.ok(pending.delete(label))
        if (!shared) {
          assert.equal(change.oldValue, null)
          assert.equal(change.newValue, null)
        } else if (label === 'full' && id === 3) {
          assert.equal(change.oldValue, expiry ? 15 : 16)
          assert.equal(change.newValue, null)
        }
      }
    }

    await cache.addMapListener(lite, target, true)
    await source.set('k', 12, 1000)
    await expect(1, false)
    await expect(3, false, true)
    assert.equal(await source.has('k'), false)
    await source.set('k', 13)
    await expect(1, false)
    if (near) {
      assert.equal(await near.get('k'), 13)
      assert.equal(near.stats.residentEntries, 1)
    }
    await source.delete('k')
    await expect(3, false)
    if (near) assert.equal(near.stats.residentEntries, 0)

    await cache.addMapListener(full, target)
    await source.set('k', 14)
    await expect(1, true)
    await reconnect(full)
    await source.set('k', 15, 1000)
    await expect(2, true)
    await expect(3, true, true)
    await source.set('k', 16)
    await expect(1, true)
    await source.delete('k')
    await expect(3, true)
    await cache.removeMapListener(lite, target)
    await cache.removeMapListener(full, target)
    await near?.close()
  }
}

describe('Map event flags and key priming', function () {
  this.timeout(30000)
  for (const format of ['json', 'pof']) {
    for (const storage of ['pof', 'java']) {
      for (const cacheProtocol of ['v0', 'v1']) {
        it('reports ' + cacheProtocol + ' event metadata on ' + format + ' to ' + storage, async () => {
          const reader = new Session({ format, cacheProtocol })
          const writer = new Session({ format })
          try {
            await Promise.all([priming, targeted, deletions('k'), deletions(null)]
              .map(run => observe(reader, writer, storage, run)))
          } finally {
            await Promise.all([reader.close(), writer.close()])
          }
        })
      }
    }
  }
})
