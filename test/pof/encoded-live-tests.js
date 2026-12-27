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
const { Session, event, PofFrame } = require('../../lib')
const { Account, accountType } = require('./account')
const manifest = require('./manifest')(readFileSync(process.env.S1_MANIFEST))
const account = manifest.vectors.find(row => row.id === 'account-v2').framedHex
const frame = hex => new PofFrame(Buffer.from(hex, 'hex'))

for (const storage of ['pof', 'java']) {
  describe('Encoded near cache and membership on ' + storage + ' storage', function () {
    this.timeout(20000)

    for (const format of ['json', 'pof']) {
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
