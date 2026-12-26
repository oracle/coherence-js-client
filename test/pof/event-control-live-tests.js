/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Public v0 MapEventFilter checks against the Java S3 scenarios.
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { EventEmitter, once, on } = require('node:events')
const { readFileSync } = require('node:fs')
const { describe, it, beforeEach, afterEach } = require('mocha')
const { Session, Filters, Extractors, event } = require('../../lib')
const readManifest = require('./manifest')

const { masks, events } = readManifest(readFileSync(process.env.S1_MANIFEST)).view
const predicate = Filters.greater(Extractors.identity(), 10)

const { READY, RESET } = event.ListenerLifecycleEvent
const select = action => Filters.event(predicate, masks[action])

// Buffer delivery before each write resolves. The tagged listener verifies
// the actual route chosen by the v0 client, including both filter IDs.
async function listen (cache, actions, run) {
  const delivered = new EventEmitter()
  const messages = on(delivered, 'event', { signal: AbortSignal.timeout(12000) })
  const listeners = new Map()
  async function expect (key, action, oldValue, newValue) {
    const { value: [route, change] } = await messages.next()
    assert.equal(route, action)
    assert.equal(change.key, key)
    assert.equal(change.id, oldValue === null ? 1 : newValue === null ? 3 : 2)
    if (action === 'upsert') {
      assert.equal(change.newValue, newValue)
      assert.equal(change.oldValue, oldValue)
    } else if (actions.length === 1) {
      assert.equal(change.oldValue, null)
      assert.equal(change.newValue, null)
    }
  }
  try {
    for (const action of actions) {
      const listener = new event.MapListener()
      for (const type of Object.values(event.MapEventType)) {
        listener.on(type, change => delivered.emit('event', action, change))
      }
      await cache.addMapListener(listener, select(action), action === 'remove')
      listeners.set(action, listener)
    }
    await run(expect, listeners)
  } finally {
    await messages.return()
    for (const [action, listener] of listeners) {
      await cache.removeMapListener(listener, select(action))
    }
  }
}

async function snapshot (cache) {
  const entries = await cache.entries(predicate)
  return new Map([...entries].map(e => [e.key, e.value]))
}

for (const storage of ['pof', 'java']) {
  describe('POF v0 event controls with ' + storage + ' storage', function () {
    this.timeout(15000)
    let subscriber, writer, cache, source
    beforeEach(() => {
      const name = storage + '-js-events-' + randomUUID()
      subscriber = new Session({ format: 'pof' })
      writer = new Session({ format: 'pof' })
      cache = subscriber.getCache(name)
      source = writer.getCache(name)
    })
    afterEach(async () => { await Promise.all([subscriber.close(), writer.close()]) })

    it('checks all eight S3 transitions using the lite removal and full upsert masks', async () => {
      await listen(cache, ['remove', 'upsert'], async expect => {
        for (const { old: before, new: after, action } of events) {
          if (before !== null) {
            await source.set('k', before)
            if (before > 10) await expect('k', 'upsert', null, before)
          }
          if (after === null) await source.delete('k')
          else await source.set('k', after)
          if (action !== 'ignore') await expect('k', action, before, after)
          // Same-key marker bounds the ignored cases without a timing assumption.
          await source.set('k', 31)
          await expect('k', 'upsert', after, 31)
          await source.delete('k')
          await expect('k', 'remove', 31, null)
        }
      })
    })

    it('repairs missed writes by a filtered snapshot after each gap and recreates an empty cache', async () => {
      const name = cache.name
      await listen(cache, ['remove', 'upsert'], async (expect, listeners) => {
        await source.set('a', 12)
        await expect('a', 'upsert', null, 12)
        const initial = await snapshot(cache)
        await source.set('a', 17)
        await expect('a', 'upsert', 12, 17)
        assert.notDeepEqual(await snapshot(cache), initial)
        const upserts = listeners.get('upsert')
        for (let cycle = 0; cycle < 3; ++cycle) {
          // Hold only the reader's reconnect until both writes have completed.
          const stream = await cache.mapEventsHandler.ensureStream()
          const reset = once(upserts, RESET)
          const ready = once(upserts, READY)
          const wait = cache.client.waitForReady
          let resume
          const gate = new Promise(resolve => { resume = resolve })
          cache.client.waitForReady = (...args) => gate.then(() => wait.apply(cache.client, args))
          try {
            stream.cancel()
            await reset
            await source.setAll(new Map([['b', 24], ['a', 8]]))
          } finally {
            cache.client.waitForReady = wait
            resume()
          }
          await ready
          assert.deepEqual(await snapshot(cache), new Map([['b', 24]]))
          await source.set('b', 33)
          await expect('b', 'upsert', 24, 33)
          assert.deepEqual(await snapshot(cache), new Map([['b', 33]]))
        }
      })
      await cache.truncate()
      await cache.set('a', 16)
      const destroyed = once(source, event.MapLifecycleEvent.DESTROYED)
      await cache.destroy()
      await destroyed
      cache = subscriber.getCache(name)
      source = writer.getCache(name)
      await listen(cache, ['remove', 'upsert'], async expect => {
        assert.deepEqual(await snapshot(cache), new Map())
        await source.set('a', 22)
        await expect('a', 'upsert', null, 22)
        assert.deepEqual(await snapshot(cache), new Map([['a', 22]]))
      })
    })

    it('receives just the key for a standalone lite removal filter', async () => {
      await listen(cache, ['remove'], async expect => {
        await source.set('k', 11)
        await source.set('k', 8)
        await expect('k', 'remove', 11, 8)
      })
    })
  })
}
