/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { once, EventEmitter } = require('node:events')
const { randomUUID } = require('node:crypto')
const { event, Session } = require('../../lib')

const { INSERT, UPDATE, DELETE } = event.MapEventType

// Delay the callback or the stream terminal after the real server has read
// the data. The independent writer then changes those keys before admission.
function observe (cache) {
  const get = cache.client.get.bind(cache.client)
  const getAll = cache.client.getAll.bind(cache.client)
  const decode = key => cache.serializer.deserialize(key)
  const single = []
  const bulk = []
  const held = Promise.withResolvers()
  const ended = Promise.withResolvers()
  cache.client.get = (request, metadata, options, callback) => {
    single.push(decode(request.getKey_asU8()))
    if (single.length !== 1) return get(request, metadata, options, callback)
    return get(request, metadata, options, (err, response) => {
      if (err) held.reject(err)
      else held.resolve(() => callback(null, response))
    })
  }
  cache.client.getAll = (request, options) => {
    bulk.push(request.getKeyList_asU8().map(decode))
    const call = getAll(request, options)
    if (bulk.length !== 1) return call
    const rows = new EventEmitter()
    rows.cancel = () => call.cancel()
    call.on('data', row => rows.emit('data', row))
    call.on('error', error => ended.reject(error))
    call.on('end', () => ended.resolve(() => rows.emit('end')))
    return rows
  }
  return { single, bulk, held: held.promise, ended: ended.promise }
}

async function run (format, storage) {
  const reader = new Session({ format })
  const writer = new Session({ format })
  const name = storage + '-near-' + randomUUID()
  const source = writer.getCache(name)
  const cache = reader.getCache(name)
  const listener = new event.MapListener()
  const { single, bulk, held, ended } = observe(cache)
  const change = async (type, key, mutate) => {
    const pending = once(listener, type)
    await mutate()
    const [received] = await pending
    assert.equal(received.key, key)
  }
  try {
    await source.setAll(new Map([['a', 10], ['b', false], ['c', 0]]))
    const near = await cache.near({ mode: 'invalidate', maxEntries: 12, maxBytes: 8192 })
    await cache.addMapListener(listener, null, true)
    try {
      const old = near.get('a')
      const joined = near.getOrDefault('a', 99)
      const release = await held
      await change(UPDATE, 'a', () => source.set('a', 11))
      assert.equal(await near.get('a'), 11)
      release()
      assert.deepEqual(await Promise.all([old, joined]), [10, 10])
      assert.equal(await near.get('a'), 11)
      assert.deepEqual(single, ['a', 'a'])

      const result = near.getAll(['a', 'b', 'b', 'c', 'absent'])
      const complete = await ended
      await change(DELETE, 'b', () => source.delete('b'))
      await change(INSERT, 'absent', () => source.set('absent', 12))
      complete()
      assert.deepEqual(new Map(await result), new Map([['a', 11], ['b', false], ['c', 0]]))
      const current = await near.getAll(['a', 'b', 'c', 'absent'])
      assert.deepEqual(new Map(current), new Map([['a', 11], ['absent', 12], ['c', 0]]))
      assert.deepEqual(bulk, [['b', 'c', 'absent'], ['b', 'absent']])

      const expired = once(listener, DELETE)
      await change(INSERT, 'ttl', () => source.set('ttl', 21, 1000))
      assert.equal(await near.get('ttl'), 21)
      assert.equal((await expired)[0].key, 'ttl')
      assert.equal(await near.getOrDefault('ttl', 42), 42)
      assert.deepEqual(single, ['a', 'a', 'ttl', 'ttl'])
    } finally {
      await near.close()
    }
    await change(UPDATE, 'a', () => source.set('a', 15))
    assert.equal(await cache.get('a'), 15)
    await cache.removeMapListener(listener)
    assert.equal(cache.mapEventsHandler.groups.size, 0)
    await cache.destroy()
  } finally {
    await Promise.all([reader.close(), writer.close()])
  }
}

// Hold the actual replacement filter ACK. Reads during this interval must
// bypass both the old resident and any previous unprotected read.
async function recover (format, storage) {
  const reader = new Session({ format })
  const writer = new Session({ format })
  const name = storage + '-near-reset-' + randomUUID()
  const cache = reader.getCache(name)
  const source = writer.getCache(name)
  const listener = new event.MapListener()
  const manager = cache.mapEventsHandler
  let calls = 0
  const get = cache.client.get.bind(cache.client)
  cache.client.get = (...args) => {
    calls++
    return get(...args)
  }
  try {
    await source.set('key', 10)
    const near = await cache.near()
    await cache.addMapListener(listener, null, true)
    try {
      assert.equal(await near.get('key'), 10)
      assert.equal(await near.get('key'), 10)
      assert.equal(calls, 1)
      const stream = await manager.ensureStream()
      const held = Promise.withResolvers()
      const receive = manager.handleResponse.bind(manager)
      manager.handleResponse = response => {
        if (response.getSubscribed() && manager.current?.pending?.request.getFilterid()) {
          held.resolve(() => receive(response))
        } else receive(response)
      }
      const ready = once(listener, event.ListenerLifecycleEvent.READY)
      stream.cancel()
      const acknowledge = await held.promise
      manager.handleResponse = receive
      // No event is needed to demonstrate the original hit was purged.
      assert.equal(await near.get('key'), 10)
      assert.equal(await near.get('key'), 10)
      assert.equal(calls, 3)
      assert.equal(near.stats.bypasses, 2)
      assert.equal(near.stats.invalidations, 1)
      assert.equal(near.stats.residentBytes, 0)
      acknowledge()
      await ready
      assert.equal(await near.get('key'), 10)
      assert.equal(await near.get('key'), 10)
      assert.equal(calls, 4)
      const deleted = once(listener, DELETE)
      await source.delete('key')
      await deleted
      assert.equal(await near.get('key'), null)
      assert.equal(calls, 5)
      assert.equal(near.stats.misses, 3)
      assert.equal(near.stats.hits, 2)
      assert.equal(near.stats.invalidations, 2)
    } finally {
      await near.close()
    }
    await cache.removeMapListener(listener)
    await cache.destroy()
  } finally {
    await Promise.all([reader.close(), writer.close()])
  }
}

// Use a second session and an acknowledged listener as an event barrier.
// Include the same-key marker after each S3 transition.
async function changes (format, storage, events = []) {
  const reader = new Session({ format })
  const writer = new Session({ format })
  const name = storage + '-near-change-' + randomUUID()
  const cache = reader.getCache(name)
  const source = writer.getCache(name)
  const listener = new event.MapListener()
  try {
    await cache.addMapListener(listener)
    const near = await cache.near()
    const check = async (type, value, write) => {
      // The public listener was registered first. Even a read started
      // synchronously inside its callback must see the invalidation.
      let reentrant
      listener.once(type, () => { reentrant = near.get('k') })
      const received = once(listener, type)
      await write()
      assert.equal((await received)[0].key, 'k')
      assert.equal(await reentrant, value)
      assert.equal(await cache.get('k'), value)
    }
    for (const { old: before, new: after } of events) {
      if (before !== null) await check(INSERT, before, () => source.set('k', before))
      if (after === null) await check(DELETE, null, () => source.delete('k'))
      else await check(before === null ? INSERT : UPDATE, after, () => source.set('k', after))
      await check(after === null ? INSERT : UPDATE, 31, () => source.set('k', 31))
      await check(DELETE, null, () => source.delete('k'))
    }
    await check(INSERT, 41, () => source.set('k', 41))
    await check(DELETE, null, () => source.clear())
    await check(INSERT, 42, () => source.set('k', 42))
    const truncated = once(cache, event.MapLifecycleEvent.TRUNCATED)
    const inserted = once(listener, INSERT)
    await source.truncate()
    await source.set('k', 43)
    await Promise.all([truncated, inserted])
    assert.equal(near.stats.residentBytes, 0)
    assert.equal(await near.get('k'), 43)
    await near.close()
    await cache.removeMapListener(listener)
    await cache.destroy()
  } finally {
    await Promise.all([reader.close(), writer.close()])
  }
}

// Delay a completed write across destroy and recreation. Its final invalidation
// must belong to the retired handle even if the name and key are reused.
async function lifecycle (format, storage) {
  const reader = new Session({ format })
  const writer = new Session({ format })
  const name = storage + '-near-life-' + randomUUID()
  try {
    const cache = reader.getCache(name)
    const source = writer.getCache(name)
    const old = await cache.near()
    const sent = Promise.withResolvers()
    const put = cache.client.put.bind(cache.client)
    cache.client.put = (request, metadata, options, callback) => {
      put(request, metadata, options, (err, result) => {
        if (err) sent.reject(err)
        else sent.resolve(() => callback(null, result))
      })
    }
    const pending = cache.set('a', 12)
    const complete = await sent.promise
    assert.equal(await old.get('a'), 12)
    const destroyed = once(cache, event.MapLifecycleEvent.DESTROYED)
    await source.destroy()
    await destroyed
    await assert.rejects(old.get('a'), /closed/)
    const replacement = reader.getCache(name)
    const current = await replacement.near()
    assert.equal(await current.get('a'), null)
    const listener = new event.MapListener()
    await replacement.addMapListener(listener, null, true)
    const inserted = once(listener, INSERT)
    await replacement.set('a', 13)
    await inserted
    assert.equal(await current.get('a'), 13)
    complete()
    await pending
    await old.close()
    assert.equal(await current.get('a'), 13)
    assert.equal(current.stats.hits, 1)
    await replacement.removeMapListener(listener)
    await replacement.release()
    await assert.rejects(current.get('a'), /closed/)
    const next = await reader.getCache(name).near()
    assert.equal(await next.get('a'), 13)
    await reader.close()
    await assert.rejects(next.get('a'), /closed/)
    assert.equal(next.stats.residentBytes, 0)
    await writer.getCache(name).clear()
  } finally {
    await Promise.all([reader.close(), writer.close()])
  }
}

async function siblings (storage) {
  const session = new Session()
  const name = storage + '-near:formats-' + randomUUID()
  const json = session.getCache(name, 'json')
  const pof = session.getCache(name, 'pof')
  try {
    await json.set('a', 'first')
    const left = await json.near()
    const right = await pof.near()
    assert.equal(await left.get('a'), 'first')
    assert.equal(await right.get('a'), 'first')
    // Even an unrelated key must purge the other format synchronously.
    const changed = pof.set('other', 'second')
    assert.equal(left.stats.residentEntries, 0)
    assert.equal(right.stats.residentEntries, 1)
    await changed
    await json.set('a', 'last')
    assert.equal(right.stats.residentEntries, 0)
    assert.equal(await right.get('a'), 'last')
    await json.release()
    await assert.rejects(left.get('a'), /closed/)
    assert.equal(await right.get('a'), 'last')
    await right.close()
    await pof.clear()
  } finally {
    await session.close()
  }
}

module.exports = { run, recover, changes, lifecycle, siblings }
