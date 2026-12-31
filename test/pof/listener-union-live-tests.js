/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { it } = require('mocha')
const { event, filter, Filters, Session } = require('../../lib')

const { UPDATE } = event.MapEventType
const { READY } = event.ListenerLifecycleEvent

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`delivers overlapping listeners on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(20000)
    const reader = new Session({ cacheProtocol, format })
    const writer = new Session({ format })
    const name = storage + '-listener-union-' + randomUUID()
    const cache = reader.getCache(name)
    const source = writer.getCache(name)
    const seen = []
    const user = new event.MapListener().on(UPDATE, change => seen.push(change.newValue))
    const witness = new event.MapListener()
    const updates = Filters.event(Filters.always(), filter.MapEventFilter.UPDATED)
    const signal = AbortSignal.timeout(15000)
    const expected = []
    async function update (value, subscribed = true) {
      const pending = once(witness, UPDATE, { signal })
      await source.set('one', value)
      assert.equal((await pending)[0].newValue, value)
      if (subscribed) expected.push(value)
      assert.deepEqual(seen, expected)
    }
    try {
      await source.set('one', 1)
      await cache.addMapListener(user, 'one')
      await cache.addMapListener(user, updates)
      await cache.addMapListener(user)
      await cache.addMapListener(witness, 'one')
      await update(2)
      const stream = await cache.mapEventsHandler.ensureStream()
      const ready = once(user, READY, { signal })
      stream.cancel()
      await ready
      await update(3)
      await cache.removeMapListener(user, 'one')
      await update(4)
      await cache.removeMapListener(user, updates)
      await update(5)
      await cache.removeMapListener(user)
      await update(6, false)
      await cache.removeMapListener(witness, 'one')
      assert.equal(cache.mapEventsHandler.routes.size, 0)
      console.log('LISTENER_UNION', cacheProtocol, format, storage, seen.length)
    } finally {
      await Promise.all([reader.close(), writer.close()])
    }
  })
}
