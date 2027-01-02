/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { it } = require('mocha')
const { Session, event, Filters, CacheEventFilter, EventOrigin } = require('../../lib')
const { withProcessorScenario } = require('./processor-scenario')

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`validates event masks before registration and preserves recovery on ${cacheProtocol} ${format} ${storage}`, async function () {
    this.timeout(30000)
    await withProcessorScenario({ prefix: 'event-masks', cacheProtocol, format, storage }, async ({ cache, near, observer, before }) => {
      const manager = cache.mapEventsHandler
      const user = new event.MapListener()
      const initialGroups = new Map(manager.groups)
      const initialRoutes = new Map(manager.routes)
      const change = manager.change
      const target = Filters.event(Filters.always())
      try {
        manager.change = () => assert.fail('invalid selector entered the registration queue')
        for (const mask of [0, 64, -1, 1.5]) {
          target.mask = mask
          await assert.rejects(cache.addMapListener(user, target), /event mask/)
          await assert.rejects(cache.removeMapListener(user, target), /event mask/)
        }
        if (format === 'json') {
          for (const syntheticMask of [0, 4]) {
            target.toJSON = () => ({ '@class': 'util.filter.CacheEventFilter', mask: 7, syntheticMask })
            await assert.rejects(cache.addMapListener(user, target), /event origin/)
            await assert.rejects(cache.removeMapListener(user, target), /event origin/)
          }
        }
        assert.deepEqual(manager.groups, initialGroups)
        assert.deepEqual(manager.routes, initialRoutes)
        assert.equal(await near.get('one'), 7)
        assert.equal(near.stats.invalidations, before)
      } finally { manager.change = change }

      const writer = new Session({ cacheProtocol: 'v0', format: 'json' })
      const source = writer.getCache(cache.name)
      const selected = format === 'json' ? Filters.event(Filters.always())
        : new CacheEventFilter(7, null, EventOrigin.Natural)
      let origin = 2
      if (format === 'json') selected.toJSON = () => ({ '@class': 'filter.CacheEventFilter', mask: 7,
        syntheticMask: origin, filter: Filters.always() })
      try {
        await cache.addMapListener(user, selected)
        const groups = manager.groups.size
        origin = 4
        if (format === 'json') {
          await assert.rejects(cache.removeMapListener(user, selected), /event origin/)
          assert.equal(manager.groups.size, groups)
        }
        const ready = once(user, event.ListenerLifecycleEvent.READY, { signal: AbortSignal.timeout(10000) })
        const stream = await manager.ensureStream()
        stream.cancel()
        await ready
        const update = once(user, event.MapEventType.UPDATE, { signal: AbortSignal.timeout(10000) })
        await source.set('one', 11)
        const [row] = await update
        assert.equal(row.key, 'one')
        assert.equal(row.oldValue, 7)
        assert.equal(row.newValue, 11)
        assert.equal(row.synthetic, false)
        origin = 2
        await cache.removeMapListener(user, selected)
        assert.equal(manager.groups.size, initialGroups.size)
        assert.equal(manager.routes.size, initialRoutes.size)
        await observer.assertStored('one', 11)
        assert.equal(await near.get('one'), 11)
        console.log('EVENT_MASKS', cacheProtocol, format, storage)
      } finally { await writer.close() }
    })
  })
}
