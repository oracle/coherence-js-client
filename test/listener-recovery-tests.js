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
const { Session, Filters, filter, event } = require('../lib')

const { RESET, READY } = event.ListenerLifecycleEvent
const { UPDATE } = event.MapEventType

describe('v0 listener recovery with an independent writer', function () {
  this.timeout(30000)

  it('keeps equal subscriptions live across payload changes and three interrupted streams', async () => {
    const reader = new Session()
    const writer = new Session()
    const name = 'js-listeners-' + randomUUID()
    const cache = reader.getCache(name)
    const source = writer.getCache(name)
    const select = () => Filters.event(Filters.always(), filter.MapEventFilter.ALL)
    const first = new event.MapListener()
    const second = new event.MapListener()
    const user = new event.MapListener()
    let removed = 0
    first.on(UPDATE, () => ++removed)
    try {
      await source.set('a', 1)
      await cache.addMapListener(first, select(), true)
      await cache.addMapListener(second, select(), true)
      await cache.addMapListener(user, select(), false)
      await cache.removeMapListener(first, select())
      for (let i = 1; i <= 3; ++i) {
        const stream = await cache.mapEventsHandler.ensureStream()
        const reset = once(second, RESET)
        const ready = once(second, READY)
        stream.cancel()
        await reset
        await ready
        assert.notEqual(await cache.mapEventsHandler.ensureStream(), stream)
        const full = once(user, UPDATE)
        const shared = once(second, UPDATE)
        await source.set('a', i + 1)
        const [change] = await full
        assert.equal(change.oldValue, i)
        assert.equal(change.newValue, i + 1)
        assert.equal((await shared)[0].key, 'a')
      }
      await cache.removeMapListener(user, select())
      const lite = once(second, UPDATE)
      await source.set('a', 5)
      const [change] = await lite
      assert.equal(change.key, 'a')
      assert.equal(change.newValue, null)
      assert.equal(removed, 0)
      await cache.removeMapListener(second, select())
      assert.equal(cache.mapEventsHandler.routes.size, 0)
      await cache.destroy()
    } finally {
      await Promise.all([reader.close(), writer.close()])
    }
  })
})
