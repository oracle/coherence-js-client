/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { readFileSync } = require('node:fs')
const { describe, it } = require('mocha')
const { Session, event, Filters, PofFrame } = require('../../lib')
const { Account, accountType } = require('./account')
const manifest = require('./manifest')(readFileSync(process.env.S1_MANIFEST))
const account = manifest.vectors.find(row => row.id === 'account-v2').framedHex
const frame = hex => new PofFrame(Buffer.from(hex, 'hex'))

// Pause the replacement transport before INIT. Closing one reader must
// not depend on this callback, and sibling reads must bypass admission.
async function holdReconnect (cache, peer, listener, first, survivor, raw) {
  const stream = await cache.mapEventsHandler.ensureStream()
  const waiting = Promise.withResolvers()
  const ready = cache.client.waitForReady.bind(cache.client)
  cache.client.waitForReady = (deadline, callback) => {
    cache.client.waitForReady = ready
    waiting.resolve(() => ready(deadline, callback))
  }
  const restored = once(listener, event.ListenerLifecycleEvent.READY)
  stream.cancel()
  const resume = await waiting.promise
  try {
    for (const reader of [first, survivor, raw].filter(Boolean)) assert.equal(reader.stats.residentBytes, 0)
    await first.close()
    assert.ok(first.closed)
    assert.ok(!survivor.closed)
    await peer.set('a', 'gap')
    assert.equal(await survivor.get('a'), 'gap')
    assert.equal(survivor.stats.bypasses, 1)
    assert.equal(survivor.stats.residentEntries, 0)
  } finally {
    resume()
  }
  await restored
  assert.equal(await survivor.get('a'), 'gap')
  assert.equal(await survivor.get('a'), 'gap')
  if (raw) assert.deepEqual((await raw.get('a')).toBuffer(), (await cache.encoded().get('a')).toBuffer())
}

async function checkRecreation (reader, cache, peer, survivor) {
  const truncated = once(cache, event.MapLifecycleEvent.TRUNCATED)
  await peer.truncate()
  await truncated
  assert.equal(survivor.stats.residentEntries, 0)
  assert.equal(await survivor.get('a'), null)
  const destroyed = once(cache, event.MapLifecycleEvent.DESTROYED)
  await peer.destroy()
  await destroyed
  assert.ok(survivor.closed)
  await assert.rejects(survivor.get('a'), /closed/)
  const replacement = reader.getCache(cache.name)
  assert.notEqual(replacement, cache)
  const fresh = await replacement.near()
  assert.equal(await fresh.get('a'), null)
  await replacement.set('a', 'new')
  const view = await replacement.view(Filters.always())
  const temporary = await replacement.near()
  assert.equal(await temporary.get('a'), 'new')
  await temporary.close()
  assert.equal(view.get('a'), 'new')
  await view.close()
  assert.equal(await fresh.get('a'), 'new')
  await replacement.release()
  assert.ok(fresh.closed)
  assert.equal(fresh.stats.residentBytes, 0)
}

for (const storage of ['pof', 'java']) {
  describe('Encoded near cache and membership on ' + storage + ' storage', function () {
    this.timeout(20000)

    for (const format of ['json', 'pof']) {
      it(format + ' isolates near readers across a held reconnect and cache recreation', async () => {
        const reader = new Session({ format })
        const writer = new Session({ format })
        const name = storage + '-readers-' + randomUUID()
        const cache = reader.getCache(name)
        const peer = writer.getCache(name)
        const listener = new event.MapListener()
        try {
          await peer.setAll(new Map([['a', 'one'], ['b', null]]))
          await cache.addMapListener(listener, null, true)
          const first = await cache.near({ maxEntries: 1 })
          const survivor = await cache.near({ maxEntries: 2 })
          const raw = format === 'pof' ? await cache.encoded().near() : undefined
          assert.equal(cache.mapEventsHandler.groups.size, 1)
          assert.equal(await first.get('b'), null)
          assert.equal(await first.get('a'), 'one')
          assert.equal(first.stats.evictions, 1)
          assert.equal(survivor.stats.residentEntries, 0)
          assert.equal((await survivor.getAll(['a', 'b', 'missing'])).size, 2)
          assert.equal(await survivor.getOrDefault('b', 'missing'), null)
          if (raw) {
            const rows = await raw.getAll(['a', 'b', 'missing'])
            assert.equal(rows.size, 2)
            assert.equal(rows.get('b').toBuffer().toString('hex'), '1564')
          }
          const changed = once(listener, event.MapEventType.UPDATE)
          await peer.set('a', 'two')
          await changed
          for (const front of [first, survivor, raw].filter(Boolean)) assert.equal(front.stats.invalidations, 1)
          assert.equal(await first.get('a'), 'two')
          await holdReconnect(cache, peer, listener, first, survivor, raw)
          const updated = once(listener, event.MapEventType.UPDATE)
          await peer.set('a', 'restored')
          await updated
          assert.equal(await survivor.get('a'), 'restored')
          if (raw) {
            assert.equal(raw.stats.residentEntries, 0)
            await raw.close()
          }
          await cache.removeMapListener(listener)
          await checkRecreation(reader, cache, peer, survivor)
        } finally {
          await Promise.all([reader.close(), writer.close()])
        }
      })

      it(format + ' hasEntry distinguishes missing, null, false and mismatches', async () => {
        const session = new Session({ format, pofTypes: [accountType] })
        try {
          const cache = session.getCache(storage + '-membership-' + randomUUID())
          assert.equal(await cache.hasEntry('missing', null), false)
          await cache.set('null', null)
          assert.equal(await cache.hasEntry('null', null), true)
          assert.equal(await cache.hasEntry('null', false), false)
          await cache.set('flag', false)
          assert.equal(await cache.hasEntry('flag', false), true)
          assert.equal(await cache.hasEntry('flag', true), false)
          if (format === 'pof') {
            await cache.set(1, 1n)
            assert.equal(await cache.hasEntry(1, 1n), true)
            assert.equal(await cache.hasEntry(1n, 1n), false)
            assert.equal(await cache.hasEntry(1, 1), false)
            await cache.set('a', new Account('Ada', 42n, 'EUR'))
            assert.equal(await cache.hasEntry('a', new Account('Ada', 42n, 'EUR')), true)
            assert.equal(await cache.hasEntry('a', new Account('Ada', 43n, 'EUR')), false)
          }
        } finally {
          await session.close()
        }
      })
    }

    it('invalidates before a shared full listener reads an unregistered value', async () => {
      const reader = new Session({ format: 'pof' })
      const writer = new Session({ format: 'pof' })
      const name = storage + '-encoded-full-' + randomUUID()
      const cache = reader.getCache(name)
      const peer = writer.getCache(name)
      try {
        await peer.set('k', 7)
        const front = await cache.encoded().near()
        const listener = new event.MapListener()
        const seen = Promise.withResolvers()
        listener.once(event.MapEventType.UPDATE, change => seen.resolve({ change, stats: front.stats }))
        await cache.addMapListener(listener)
        await front.get('k')
        await peer.encoded().set('k', frame(account))
        const { change, stats } = await seen.promise
        assert.equal(stats.invalidations, 1)
        assert.equal(stats.residentEntries, 0)
        assert.equal(change.oldValue, 7)
        assert.throws(() => change.newValue, /Unregistered POF type/)
        assert.deepEqual((await front.get('k')).toBuffer(), frame(account).toBuffer())
        await front.close()
        await cache.removeMapListener(listener)
      } finally {
        await Promise.all([reader.close(), writer.close()])
      }
    })

    it('retains opaque bytes through reads, invalidates on writes and clears on gaps and truncate', async () => {
      const reader = new Session({ format: 'pof' })
      const writer = new Session({ format: 'pof' })
      const name = storage + '-encoded-near-' + randomUUID()
      const cache = reader.getCache(name)
      const peer = writer.getCache(name)
      const raw = cache.encoded()
      const listener = new event.MapListener()
      // Type 10003 is unknown to the service. Java storage requires a convertible value.
      const value = frame(storage === 'pof' ? '15939c010040' : account)
      const nil = frame('1564')
      try {
        await raw.setAll(new Map([['a', value], ['b', nil]]))
        const front = await raw.near({ maxBytes: 1024 })
        await cache.addMapListener(listener, null, true)
        const rows = await front.getAll(['a', 'b', 'missing'])
        assert.equal(rows.size, 2)
        assert.deepEqual(rows.get('a').toBuffer(), value.toBuffer())
        assert.deepEqual(rows.get('b').toBuffer(), nil.toBuffer())
        assert.equal(front.stats.residentBytes, 8 + value.toBuffer().length + nil.toBuffer().length)
        rows.get('a').toBuffer().fill(0)
        assert.deepEqual((await front.get('a')).toBuffer(), value.toBuffer())
        assert.deepEqual((await front.get('b')).toBuffer(), nil.toBuffer())
        await assert.rejects(cache.get('a'), /Unregistered POF type/)
        assert.equal(front.stats.hits, 2)
        assert.equal(front.stats.misses, 3)

        const update = async (mutate, remaining = 1) => {
          const changed = once(listener, event.MapEventType.UPDATE)
          await mutate()
          await changed
          assert.equal(front.stats.residentEntries, remaining)
        }
        await update(() => peer.setAll(new Map([['a', 'remote']])))
        assert.deepEqual((await front.get('a')).toBuffer(), (await raw.get('a')).toBuffer())
        await update(() => cache.set('a', 'local'))
        assert.deepEqual((await front.get('a')).toBuffer(), (await raw.get('a')).toBuffer())

        const stream = await cache.mapEventsHandler.ensureStream()
        const ready = once(listener, event.ListenerLifecycleEvent.READY)
        stream.cancel()
        await ready
        assert.equal(front.stats.residentBytes, 0)
        assert.deepEqual((await front.get('b')).toBuffer(), nil.toBuffer())
        await update(async () => {
          assert.deepEqual((await raw.set('b', value)).toBuffer(), nil.toBuffer())
        }, 0)
        assert.deepEqual((await front.get('b')).toBuffer(), value.toBuffer())
        const truncated = once(cache, event.MapLifecycleEvent.TRUNCATED)
        await peer.truncate()
        await truncated
        assert.equal(front.stats.residentBytes, 0)
        assert.equal(await front.get('b'), null)
        await front.close()
        await cache.removeMapListener(listener)
      } finally {
        await Promise.all([reader.close(), writer.close()])
      }
    })
  })
}
