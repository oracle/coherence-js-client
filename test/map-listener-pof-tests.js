/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { describe, it } = require('mocha')
const { Session, event, Filters, Extractors } = require('../lib')
const { MapListener, MapEventType, ListenerLifecycleEvent } = event

function changes (listener, apply) {
  for (const type of Object.values(MapEventType)) listener.on(type, apply)
  return listener
}

const select = mask => Filters.event(Filters.greater(Extractors.identity(), 10), mask)

// Exercise the subscription contracts without requiring the local caches
// themselves. Keep separate owners so closing one view cannot stop the other.
async function viewSubscriptions (cache) {
  const rows = new Map()
  const remove = changes(new MapListener(), e => rows.delete(e.key))
  const upsert = changes(new MapListener(), e => rows.set(e.key, e.newValue))
  await cache.addMapListener(remove, select(0x14), true)
  await cache.addMapListener(upsert, select(0x29), false)
  return {
    rows, remove, upsert,
    async close () {
      await cache.removeMapListener(remove, select(0x14))
      await cache.removeMapListener(upsert, select(0x29))
    }
  }
}

describe('POF filter listeners with a separate writer', function () {
  this.timeout(20000)

  it('shares all-entry invalidation, two matching views and a public subscription', async () => {
    const reader = new Session({ format: 'pof' })
    const writer = new Session({ format: 'pof' })
    const name = 'pof-js-shared-' + randomUUID()
    const cache = reader.getCache(name)
    const source = writer.getCache(name)
    const invalidated = []
    const invalidate = changes(new MapListener(), e => invalidated.push(e.key))
    const user = new MapListener()
    try {
      await cache.addMapListener(invalidate, true)
      const a = await viewSubscriptions(cache)
      const b = await viewSubscriptions(cache)
      const reset = once(invalidate, ListenerLifecycleEvent.RESET)
      await cache.addMapListener(user)
      await reset
      const insert = Promise.all([user, invalidate, a.upsert, b.upsert].map(l => once(l, MapEventType.INSERT)))
      await source.set('k', 12)
      assert.equal((await insert)[0][0].newValue, 12)
      assert.equal(a.rows.get('k'), 12)
      assert.equal(b.rows.get('k'), 12)
      await a.close()
      const update = Promise.all([user, invalidate, b.remove].map(l => once(l, MapEventType.UPDATE)))
      await source.set('k', 8)
      const [[change]] = await update
      assert.equal(change.oldValue, 12)
      assert.equal(change.newValue, 8)
      assert.equal(a.rows.get('k'), 12)
      assert.equal(b.rows.size, 0)
      const enter = Promise.all([user, invalidate, b.upsert].map(l => once(l, MapEventType.UPDATE)))
      await source.set('k', 19)
      await enter
      assert.equal(b.rows.get('k'), 19)
      assert.deepEqual(invalidated, ['k', 'k', 'k'])
      await b.close()
      await cache.removeMapListener(user)
      const deletion = once(invalidate, MapEventType.DELETE)
      await source.delete('k')
      const [lite] = await deletion
      assert.equal(lite.key, 'k')
      assert.equal(lite.oldValue, null)
      assert.equal(lite.newValue, null)
      await cache.removeMapListener(invalidate)
      assert.equal(cache.mapEventsHandler.routes.size, 0)
      await cache.destroy()
    } finally {
      await Promise.all([reader.close(), writer.close()])
    }
  })
})
