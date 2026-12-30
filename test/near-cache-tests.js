/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { setImmediate: tick, setTimeout: delay } = require('node:timers/promises')
const { describe, it } = require('mocha')
const { event, Filters } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { fixture } = require('./near/fixture')

const { RESET, READY } = event.ListenerLifecycleEvent
const { TRUNCATED, RELEASED, DESTROYED } = event.MapLifecycleEvent

describe('Invalidating near cache', () => {
  it('validates limits and waits for the all-entry lite ACK, cleaning up on rejection', async () => {
    const { cache, listeners } = fixture()
    for (const options of [{ mode: 'update' }, { maxEntries: 0 }, { maxBytes: NaN },
      { ttlMillis: Infinity }, { maxInFlight: 1.5 }]) {
      await assert.rejects(cache.near(options), /mode|limits/)
    }
    assert.equal(listeners.size, 0)
    const ack = Promise.withResolvers()
    cache.ack = (filter, lite) => {
      assert.deepEqual(filter, Filters.always())
      assert.equal(lite, true)
      return ack.promise
    }
    let opened = false
    const opening = cache.near().then(near => { opened = true; return near })
    await tick()
    assert.equal(opened, false)
    ack.reject(new Error('registration denied'))
    await assert.rejects(opening, /registration denied/)
    assert.equal(listeners.size, 0)
    assert.deepEqual(cache.internalEmitter.eventNames(), [])
  })

  it('returns each caller’s fallback without caching misses and preserves present null and falsy values', async () => {
    const { cache, single } = fixture()
    const near = await cache.near()
    const missing = Promise.all([near.get('a'), near.getOrDefault('a', false), near.getOrDefault('a', 42)])
    assert.equal(single.length, 1)
    single[0].missing()
    assert.deepEqual(await missing, [null, false, 42])
    const retry = near.getOrDefault('a', 1)
    single[1].raw(Buffer.alloc(0))
    assert.equal(await retry, null)
    assert.equal(await near.getOrDefault('a', 1), null)
    for (const key of [0, false, '', 'null']) {
      const read = near.getOrDefault(key, 'missing')
      const value = key === 'null' ? null : key
      single.at(-1).found(value)
      assert.equal(await read, value)
      assert.equal(await near.getOrDefault(key, 3), value)
    }
    assert.equal(single.length, 6)
    await near.close()
  })

  it('owns single and bulk data, coalesces overlapping callers and requests only unique misses', async () => {
    const { cache, single, bulk, bytes } = fixture()
    const near = await cache.near()
    const key = { bucket: 'Aa' }
    const first = near.get(key)
    const mixed = near.getAll([key, { bucket: 'BB' }, key, false, false, 0])
    const same = near.get({ bucket: 'BB' })
    const empty = await near.getAll([])
    assert.equal(empty.size, 0)
    key.bucket = 'other'
    assert.deepEqual(single.map(call => call.key), [{ bucket: 'Aa' }])
    assert.deepEqual(bulk.map(call => call.keys), [[{ bucket: 'BB' }, false, 0]])
    const data = bytes({ tags: [1] })
    single[0].raw(data)
    bulk[0].data({ bucket: 'BB' }, { tags: [2] })
    bulk[0].data(false, null)
    bulk[0].end()
    const result = await mixed
    data.fill(0)
    const copies = await Promise.all([first, same])
    for (const copy of copies) copy.tags[0] = 9
    assert.deepEqual(result.get({ bucket: 'Aa' }), { tags: [1] })
    assert.deepEqual(result.get({ bucket: 'BB' }), { tags: [2] })
    assert.equal(result.has(false), true)
    assert.equal(result.get(false), null)
    assert.equal(result.has(0), false)
    result.get({ bucket: 'Aa' }).tags.push(3)
    for (const k of result.keys()) if (k) k.bucket = 'changed'
    const next = near.getAll([{ bucket: 'Aa' }, { bucket: 'BB' }, false, 0])
    assert.deepEqual(bulk[1].keys, [0])
    bulk[1].data(0, 0)
    bulk[1].end()
    assert.deepEqual((await next).get({ bucket: 'Aa' }), { tags: [1] })
    assert.equal((await near.getAll([0])).get(0), 0)
    assert.equal(bulk.length, 2)
    await near.close()
  })

  it('rejects lossy JSON keys before any fill and invalidates equivalent Unicode spellings', async () => {
    const { cache, single, bulk, change } = fixture()
    const near = await cache.near()
    for (const key of [new Date(0), { id: 1, tenant: undefined }]) {
      await assert.rejects(near.get(key), /JSON key/)
      await assert.rejects(near.getAll(['stable', key]), /JSON key/)
    }
    assert.equal(single.length + bulk.length, 0)
    const initial = near.get('🥁')
    single[0].found(3)
    assert.equal(await initial, 3)
    change('🥁', 'update', Buffer.from('\x15"\\ud83e\\udd41"'))
    const fresh = near.get('🥁')
    single[1].found(5)
    assert.equal(await fresh, 5)
    assert.equal(near.stats.bypasses, 0)
    assert.equal(near.stats.misses, 2)
    await near.close()
  })

  it('keeps a reset received at registration in force until READY', async () => {
    const { cache, single, signal } = fixture()
    cache.ack = () => signal(RESET)
    const near = await cache.near()
    for (const i of [0, 1, 2]) {
      if (i === 2) signal(READY)
      const read = near.get('key')
      single[i].found(i)
      assert.equal(await read, i)
    }
    assert.equal(await near.get('key'), 2)
    await near.close()
  })

  it('shares a failure only between current waiters and drops all rows from a failed stream', async () => {
    const { cache, single, bulk } = fixture()
    const near = await cache.near()
    const missing = near.get('x')
    const joined = near.getOrDefault('x', 1)
    single[0].reject(new Error('offline'))
    await Promise.all([assert.rejects(missing, /offline/), assert.rejects(joined, /offline/)])
    const broken = near.get('x')
    single[1].raw(Buffer.of(21, 123))
    await assert.rejects(broken, SyntaxError)
    const partial = near.getAll(['x', 'y'])
    const shared = near.get('x')
    bulk[0].data('x', 1)
    bulk[0].stream.emit('error', new Error('lost'))
    bulk[0].end()
    await Promise.all([assert.rejects(partial, /lost/), assert.rejects(shared, /lost/)])
    const retry = near.getAll(['x', 'y'])
    assert.deepEqual(bulk[1].keys, ['x', 'y'])
    bulk[1].data('x', 2)
    bulk[1].end()
    assert.equal((await retry).get('x'), 2)
    await near.close()
  })

  it('rejects malformed, duplicate and unsolicited rows without warming partial results', async () => {
    const { cache, bulk } = fixture()
    const near = await cache.near()
    for (const bad of ['malformed', 'duplicate', 'unexpected']) {
      const result = near.getAll(['a', 'b'])
      const call = bulk.at(-1)
      assert.deepEqual(call.keys, ['a', 'b'])
      call.data('a', 1)
      if (bad === 'malformed') call.raw('b', Buffer.of(21, 123))
      else call.data(bad === 'duplicate' ? 'a' : 'z', 2)
      await assert.rejects(result)
      assert.equal(call.stream.cancelled, true)
    }
    await near.close()
  })

  it('bounds active work including retired fills, coalesces requests and chunks a large iterable', async () => {
    const { cache, change, single, bulk } = fixture()
    const near = await cache.near({ maxInFlight: 2 })
    const old = near.get('a')
    change('a')
    const other = near.get('b')
    const queued = near.get('a')
    const another = near.get('a')
    assert.equal(single.length, 2)
    single[1].found(2)
    await other
    await tick()
    assert.deepEqual(single.map(call => call.key), ['a', 'b', 'a'])
    single[2].found(3)
    single[0].found(1)
    assert.deepEqual(await Promise.all([old, queued, another]), [1, 3, 3])
    assert.equal(await near.get('a'), 3)
    const read = near.getAll(new Set(['a', 'b', 'c', 'd', 'e']).values())
    assert.deepEqual(bulk[0].keys, ['c', 'd'])
    bulk[0].data('d', 4)
    bulk[0].end()
    await tick()
    assert.deepEqual(bulk[1].keys, ['e'])
    bulk[1].data('e', 5)
    bulk[1].end()
    assert.deepEqual(new Map(await read), new Map([['a', 3], ['b', 2], ['d', 4], ['e', 5]]))
    await near.close()
  })

  it('uses read recency and caps resident bytes including encoded keys', async () => {
    const { cache, single, bytes } = fixture()
    const cost = cache.keySpace.fromKey('a').length + bytes(1).length
    for (const limits of [{ maxEntries: 2 }, { maxBytes: cost * 2 }]) {
      single.length = 0
      const near = await cache.near(limits)
      const put = async key => {
        const read = near.get(key)
        single.at(-1).found(1)
        assert.equal(await read, 1)
      }
      await put('a')
      await put('b')
      assert.equal(await near.get('a'), 1)
      await put('c')
      assert.equal(await near.get('a'), 1)
      await put('b')
      assert.deepEqual(single.map(r => r.key), ['a', 'b', 'c', 'b'])
      assert.deepEqual(near.stats, {
        hits: 2, misses: 4, bypasses: 0, evictions: 2, invalidations: 0,
        expirations: 0, residentEntries: 2, residentBytes: cost * 2
      })
      await near.close()
    }
    const tiny = await cache.near({ maxBytes: cost - 1 })
    for (const i of [1, 2]) {
      const read = tiny.get('a')
      single.at(-1).found(i)
      assert.equal(await read, i)
    }
    await tiny.close()
  })

  it('does not let a late fill evict a newer resident or resurrect after local expiry', async () => {
    const { cache, single } = fixture()
    const near = await cache.near({ maxEntries: 1, ttlMillis: 40 })
    const delayed = near.get('old')
    const recent = near.get('recent')
    single[1].found(12)
    await recent
    single[0].found(11)
    assert.equal(await delayed, 11)
    assert.equal(await near.get('recent'), 12)
    await delay(60)
    const expired = near.get('recent')
    single[2].found(13)
    assert.equal(await expired, 13)
    assert.equal(near.stats.expirations, 1)
    assert.equal(near.stats.invalidations, 0)
    await near.close()
  })

  it('invalidates pending and resident keys on every event and flushes on unidentifiable keys', async () => {
    const { cache, single, change } = fixture()
    const near = await cache.near()
    for (const type of ['insert', 'update', 'delete']) {
      const old = near.get(type)
      change(type, type)
      const next = near.get(type)
      single.at(-1).found(2)
      await next
      single.at(-2).found(1)
      assert.equal(await old, 1)
      assert.equal(await near.get(type), 2)
      change(type, type)
      const third = near.get(type)
      single.at(-1).found(3)
      assert.equal(await third, 3)
    }
    change('ignored', 'update', Buffer.of(21, 123))
    const read = near.get('insert')
    single.at(-1).found(4)
    assert.equal(await read, 4)
    assert.equal(single.length, 10)
    await near.close()
  })

  it('bypasses until a fresh ACK and rejects late fills across listener reset and truncate', async () => {
    const { cache, signal, single } = fixture()
    const near = await cache.near()
    const old = near.get('key')
    signal(RESET)
    const bypass = near.get('key')
    signal(READY)
    const next = near.get('key')
    cache.internalEmitter.emit(TRUNCATED)
    const current = near.get('key')
    assert.equal(single.length, 4)
    for (const i of [3, 2, 1, 0]) single[i].found(i)
    assert.deepEqual(await Promise.all([old, bypass, next, current]), [0, 1, 2, 3])
    assert.equal(await near.get('key'), 3)
    await near.close()
  })

  it('separates typed POF keys, preserves binary ownership and rejects unsupported routing', async () => {
    const { cache, bulk, change, single } = fixture(new PofContext())
    const near = await cache.near()
    const read = near.getAll([1, 1n, true, Buffer.of(2)])
    for (const [i, key] of bulk[0].keys.entries()) bulk[0].data(key, Buffer.of(i))
    bulk[0].end()
    const map = await read
    assert.equal(map.size, 4)
    map.get(Buffer.of(2)).fill(99)
    assert.deepEqual(await near.get(Buffer.of(2)), Buffer.of(3))
    change(1n)
    const next = near.get(1n)
    single[0].found(42)
    assert.equal(await next, 42)
    assert.deepEqual(await near.get(1), Buffer.of(0))
    assert.deepEqual(await near.get(true), Buffer.of(2))
    await assert.rejects(near.get({ getAssociatedKey () {} }), /routing/)
    assert.equal(single.length, 1)
    await near.close()
  })

  it('aborts one reader including shared fills and reads bypassing during gaps', async () => {
    const { cache, single, bulk, listeners } = fixture()
    const controller = new AbortController()
    const first = await cache.near({ signal: controller.signal })
    const other = await cache.near()
    const pending = [first.get('a'), first.get('a')]
    // Suspend only the first reader while its original fill is outstanding.
    const [listener] = listeners
    listener.emit(RESET)
    pending.push(first.get('b'), first.getAll(['c']))
    const checks = pending.map(read => assert.rejects(read, /closed/))
    const sibling = other.get('a')
    assert.equal(single.length, 3)
    controller.abort()
    assert.ok(first.closed)
    assert.ok(!other.closed)
    await first.close()
    await Promise.all(checks)
    assert.equal(first.stats.bypasses, 2)
    assert.equal(listeners.size, 1)
    single[0].found(0)
    single[1].found(1)
    bulk[0].end()
    single[2].found(2)
    assert.equal(await sibling, 2)
    assert.equal(await other.get('a'), 2)
    assert.equal(other.stats.hits, 1)
    assert.equal(first.stats.residentBytes, 0)
    await other.close()
  })

  for (const cause of ['close', RELEASED, DESTROYED]) {
    it('retires queued and active reads on ' + cause + ' without leaking listeners', async () => {
      const { cache, single, listeners } = fixture()
      const near = await cache.near({ maxInFlight: 1 })
      const reads = [near.get(1), near.get(2), near.getAll([1, 2])].map(p => assert.rejects(p, /closed/))
      if (cause === 'close') await near.close()
      else cache.internalEmitter.emit(cause)
      await Promise.all(reads)
      await near.close()
      single[0].found(5)
      assert.equal(single.length, 1)
      assert.equal(listeners.size, 0)
      assert.deepEqual(cache.internalEmitter.eventNames(), [])
      await assert.rejects(near.get(1), /closed/)
    })
  }
})
