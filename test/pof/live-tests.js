/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Opt-in integration tests for the CE conversion fixture (both storage services).
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { describe, it, beforeEach, afterEach } = require('mocha')
const { Session, event, Filters } = require('../../lib')
const { Account, accountType } = require('./account')

for (const storage of ['pof', 'java']) {
  describe('Native POF over gRPC v0 with ' + storage + ' storage', function () {
    this.timeout(15000)
    let name, session, cache, other

    beforeEach(() => {
      name = storage + '-js-' + randomUUID()
      session = new Session({ format: 'pof', pofTypes: [accountType] })
      cache = session.getCache(name)
      other = new Session()
    })

    afterEach(async () => {
      await Promise.all([session.close(), other.close()])
    })

    it('keeps primitive widths across sessions and returns previous and bulk portable values', async () => {
      const reader = other.getMap(name, 'pof')
      assert.equal(await reader.getOrDefault('missing', false), false)
      assert.equal(await cache.set('a', ''), null)
      assert.equal(await cache.set('a', 0), '')
      assert.equal(await reader.get('a'), 0)
      const data = new Map([[false, 0], ['', false], [0, ''], [1, 1], [1n, 1n], ['big', 9007199254740993n],
        ['unicode', '大阪 🌍'], ['double', 1.25], ['bytes', Uint8Array.of(21, 0)], ['binary', Buffer.of(21, 0)]])
      await cache.setAll(data)
      const values = await reader.getAll([...data.keys(), 'missing'])
      assert.equal(values.size, data.size)
      for (const [key, value] of data) assert.deepEqual(values.get(key), value)

      const first = new Account('Ada', 42n, 'EUR')
      const second = new Account('Ada', 43n, 'EUR')
      assert.equal(await cache.set('a', first), 0)
      assert.deepEqual(await cache.set('a', second), first)
      assert.deepEqual(await cache.get('a'), second)
      const accounts = new Map([['a', first], ['b', second], ['compact', new Account('Bob', 1n, '')],
        ['defaults', new Account(null, 0n, null)], ['large', new Account('李', -9007199254740993n, 'JPY')]])
      await cache.setAll(accounts)
      const result = await cache.getAll(accounts.keys())
      assert.equal(result.size, accounts.size)
      for (const [key, value] of accounts) assert.deepEqual(result.get(key), value)
    })

    it('checks typed presence, conditional updates, removal and previous results', async () => {
      const first = new Account('Ada', 42n, 'EUR')
      const second = new Account('Ada', 43n, 'EUR')
      assert.equal(await cache.setIfAbsent('a', first), null)
      assert.deepEqual(await cache.setIfAbsent('a', second), first)
      assert.equal(await cache.has('a'), true)
      assert.equal(await cache.hasEntry('a', first), true)
      assert.equal(await cache.hasValue(second), false)
      assert.equal(await cache.replaceMapping('a', second, first), false)
      assert.equal(await cache.replaceMapping('a', first, second), true)
      assert.deepEqual(await cache.replace('a', first), second)
      assert.equal(await cache.removeMapping('a', second), false)
      assert.equal(await cache.removeMapping('a', first), true)
      assert.equal(await cache.delete('a'), null)
      await cache.set('a', first)
      assert.deepEqual(await cache.delete('a'), first)
      assert.equal(await cache.empty, true)
    })

    it('rejects unknown types on reads, previous values and bulk operations without a JSON retry', async () => {
      const unregistered = other.getMap(name, 'pof')
      const value = new Account('Ada', 42n, 'EUR')
      await cache.setAll(new Map([['a', value], ['b', 123]]))
      await assert.rejects(unregistered.getOrDefault('a', 'missing'), /Unregistered POF type ID/)
      await assert.rejects(unregistered.getAll(['b', 'a']), /Unregistered POF type ID/)
      await assert.rejects(unregistered.set('a', 0), /Unregistered POF type ID/)
      // Decoding the returned previous value failed after the write was applied.
      assert.equal(await cache.get('a'), 0)
      await assert.rejects(unregistered.set('b', value), /Unregistered POF type/)
      await assert.rejects(cache.getAll([{}]), /Unregistered POF type/)
      await assert.rejects(cache.setAll(new Map([['b', 42], ['c', {}]])), /Unregistered POF type/)
      assert.equal(await cache.get('b'), 123)
    })

    it('keeps handles separate by format and destroys only the exact cache name', async () => {
      const json = session.getCache(name, 'json')
      const sibling = session.getCache(name + ':second')
      assert.equal(cache, session.getMap(name, 'pof'))
      assert.equal(cache, session.getMap(name))
      assert.notEqual(cache, json)
      assert.equal(json.getSerializer().format, 'json')
      assert.equal(other.getCache(name).getSerializer().format, 'json')
      const key = cache.keySpace.fromKey('a')
      assert.equal(session.getMap(name).keySpace.fromKey('a'), key)
      for (const handle of [sibling, json, other.getCache(name, 'pof')]) {
        assert.notEqual(handle.keySpace.fromKey('a'), key)
      }
      await cache.set('a', 'from POF')
      assert.equal(await json.get('a'), 'from POF')
      await json.release()
      assert.equal(session.activeCacheCount, 2)
      assert.equal(await cache.get('a'), 'from POF')
      const replacement = session.getMap(name, 'json')
      assert.notEqual(json, replacement)
      assert.notEqual(replacement.keySpace.fromKey('a'), json.keySpace.fromKey('a'))
      await replacement.set('a', 'from JSON')
      assert.equal(await cache.get('a'), 'from JSON')
      const destroyed = once(replacement, event.MapLifecycleEvent.DESTROYED)
      await cache.destroy()
      await destroyed
      assert.deepEqual(session.activeCaches, [sibling])
    })

    it('rejects unsupported listener registrations before recording any subscription', async () => {
      const listener = new event.MapListener()
      const unsupported = Filters.always().associatedWith('west')
      for (const key of [unsupported, Filters.event(unsupported), {}, new Date(), new Account('Ada', 42, 'EUR')]) {
        await assert.rejects(cache.addMapListener(listener, key), /POF/)
        assert.equal(cache.mapEventsHandler.groups.size, 0)
        assert.equal(cache.mapEventsHandler.routes.size, 0)
      }
    })

    it('delivers full portable updates for a bare predicate with a Long operand', async () => {
      const listener = new event.MapListener()
      const predicate = () => Filters.greater('balance', 41n)
      const key = 9007199254740993n
      const before = new Account('Ada', 42n, 'EUR')
      const after = new Account('Ada', 43n, 'EUR')
      const writer = new Session({ format: 'pof', pofTypes: [accountType] })
      try {
        const source = writer.getCache(name)
        await source.set(key, before)
        await cache.addMapListener(listener, predicate())
        const update = once(listener, event.MapEventType.UPDATE, { signal: AbortSignal.timeout(5000) })
        await source.set(key, after)
        const [change] = await update
        assert.equal(change.key, key)
        assert.deepEqual(change.oldValue, before)
        assert.deepEqual(change.newValue, after)
        await cache.removeMapListener(listener, predicate())
        assert.equal(cache.mapEventsHandler.routes.size, 0)
      } finally {
        await writer.close()
      }
    })

    it('routes numeric keys by wire type, including falsy keys', async () => {
      const source = other.getMap(name, 'pof')
      const listener = new event.MapListener()
      for (const key of [0, false, '', 1, 1n]) {
        await cache.addMapListener(listener, key, false)
        const inserted = once(listener, event.MapEventType.INSERT, { signal: AbortSignal.timeout(4000) })
        await source.set(key, 'added')
        const [add] = await inserted
        assert.equal(add.key, key)
        assert.equal(add.newValue, 'added')
        await cache.removeMapListener(listener, key)
      }
    })

    it('returns portable key-listener payloads from a separate client', async () => {
      const listener = new event.MapListener()
      const source = other.getMap(name, 'pof')
      const first = new Account('Ada', 42n, 'EUR')
      await cache.addMapListener(listener, 'a')
      const inserted = once(listener, event.MapEventType.INSERT)
      await cache.set('a', first)
      const [add] = await inserted
      assert.equal(add.key, 'a')
      assert.equal(add.oldValue, null)
      assert.deepEqual(add.newValue, first)
      const updated = once(listener, event.MapEventType.UPDATE)
      await source.setAll(new Map([['a', 43n]]))
      const [change] = await updated
      assert.deepEqual(change.oldValue, first)
      assert.equal(change.newValue, 43n)
      await cache.removeMapListener(listener, 'a')
    })
  })
}
