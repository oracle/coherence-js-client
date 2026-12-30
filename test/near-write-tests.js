/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { describe, it } = require('mocha')
const { event, Filters, PofFrame, Processors, Session } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { fixture } = require('./near/fixture')

async function fill (front, single, key, value) {
  const count = single.length
  const read = front.get(key)
  assert.equal(single.length, count + 1)
  single.at(-1).found(value)
  assert.deepEqual(await read, value)
}

function hold (cache, method) {
  const callbacks = []
  cache.client[method] = (...args) => callbacks.push(args.at(-1))
  return callbacks
}

const previous = { getValue_asU8: () => Buffer.alloc(0), getValue: () => false }

describe('Local near-cache mutations without listener assistance', () => {
  for (const [method, write] of [
    ['put', cache => cache.set('a', 42)],
    ['putIfAbsent', cache => cache.setIfAbsent('a', 42)],
    ['remove', cache => cache.delete('a')],
    ['removeMapping', cache => cache.removeMapping('a', 42)],
    ['replace', cache => cache.replace('a', 42)],
    ['replaceMapping', cache => cache.replaceMapping('a', 41, 42)],
    ['invoke', cache => cache.invoke('a', Processors.nop())]
  ]) {
    it(method + ' invalidates readers and bypasses the affected key through completion', async () => {
      const { cache, single, change } = fixture()
      const front = await cache.near()
      const other = await cache.near()
      await fill(front, single, 'a', false)
      await fill(front, single, 'b', 0)
      const pending = other.get('a')
      const callbacks = hold(cache, method)
      const done = write(cache)
      assert.equal(front.stats.invalidations, 1)
      assert.equal(other.stats.invalidations, 0)
      single[2].found(null)
      assert.equal(await pending, null)
      assert.equal(other.stats.residentEntries, 0)
      const race = other.get('a')
      await fill(front, single, 'a', 1)
      callbacks[0](null, previous)
      const result = await done
      if (method.endsWith('Mapping')) assert.equal(result, false)
      single[3].found(1)
      assert.equal(await race, 1)
      change('a')
      assert.equal(front.stats.invalidations, 1)
      assert.equal(front.stats.bypasses, 1)
      assert.equal(other.stats.bypasses, 1)
      assert.equal(front.stats.residentEntries, 1)
      assert.equal(other.stats.residentEntries, 0)
      assert.equal(await front.get('b'), 0)
      await Promise.all([front.close(), other.close()])
    })
  }

  it('retires reads between overlapping writes even when the last times out', async () => {
    const { cache, single } = fixture()
    const front = await cache.near()
    const callbacks = hold(cache, 'put')
    const first = cache.set('a', 1)
    const second = cache.set('a', 2)
    callbacks[0](null, previous)
    await first
    await fill(front, single, 'a', 1)
    assert.equal(front.stats.residentEntries, 0)
    callbacks[1](new Error('deadline exceeded'))
    await assert.rejects(second, /deadline/)
    await fill(front, single, 'a', 2)
    assert.equal(front.stats.invalidations, 0)
    assert.equal(front.stats.bypasses, 1)
    await front.close()
  })

  it('tracks overlapping writes for late readers without blocking unrelated keys', async () => {
    const { cache, single, bulk } = fixture()
    const first = await cache.near()
    const callbacks = hold(cache, 'putAll')
    const input = new Map([['a', 42]])
    const one = cache.setAll(input)
    const two = cache.setAll(input)
    input.clear()
    const late = await cache.near()
    const third = cache.setAll(new Map([['c', 3]]))
    callbacks[0](null)
    await one
    const pending = late.getAll(['a', 'b', 'c'])
    for (const key of bulk[0].keys) bulk[0].data(key, 1)
    bulk[0].end()
    assert.equal((await pending).size, 3)
    assert.equal(late.stats.bypasses, 2)
    assert.equal(late.stats.residentEntries, 1)
    assert.equal(await late.get('b'), 1)
    await fill(first, single, 'a', 1)
    assert.equal(first.stats.residentEntries, 0)
    callbacks[1](new Error('deadline'))
    await assert.rejects(two, /deadline/)
    await fill(late, single, 'a', 42)
    await fill(late, single, 'c', 1)
    assert.equal(late.stats.residentEntries, 2)
    assert.equal(late.stats.bypasses, 3)
    callbacks[2](null)
    await third
    await fill(late, single, 'c', 3)
    assert.equal(await late.get('a'), 42)
    assert.equal(late.stats.hits, 2)
    await Promise.all([first.close(), late.close()])
  })

  it('bypasses across first attachment and bounds large mutation reservations', async () => {
    const { cache, single } = fixture()
    const callbacks = hold(cache, 'putAll')
    const first = cache.setAll(new Map([['a', 1]]))
    const late = await cache.near()
    await fill(late, single, 'a', 0)
    assert.equal(late.stats.bypasses, 1)
    callbacks[0](null)
    await first
    await fill(late, single, 'a', 1)
    const large = cache.setAll(new Map(Array.from({ length: 257 }, (_, n) => [n, n])))
    assert.equal(late.stats.residentEntries, 0)
    await fill(late, single, 'a', 1)
    assert.equal(late.stats.bypasses, 2)
    callbacks[1](null)
    await large
    await fill(late, single, 'a', 1)
    assert.equal(await late.get('a'), 1)
    await late.close()
  })

  it('captures putAll wire keys once and fences a delayed bulk read on failure', async () => {
    const { cache, single, bulk } = fixture()
    const front = await cache.near()
    const key = { id: 1 }
    const input = new Map([[key, 0], [false, 1]])
    await fill(front, single, key, 10)
    await fill(front, single, false, 11)
    await fill(front, single, 'stable', 12)
    const callbacks = hold(cache, 'putAll')
    const done = cache.setAll(input)
    input.clear()
    key.id++
    const read = front.getAll([{ id: 1 }, false, 'stable'])
    assert.deepEqual(bulk[0].keys, [{ id: 1 }, false])
    bulk[0].data(false, 11)
    callbacks[0](new Error('putAll failed'))
    await assert.rejects(done, /putAll failed/)
    bulk[0].data({ id: 1 }, 10)
    bulk[0].end()
    assert.equal((await read).size, 3)
    assert.equal(front.stats.residentEntries, 1)
    assert.equal(await front.get('stable'), 12)
    await front.close()
  })

  it('uses explicit processor keys and flushes unknown scopes through the stream terminal', async () => {
    const { cache, single } = fixture()
    const front = await cache.near()
    const proc = Processors.nop()
    const stream = new EventEmitter()
    cache.client.invokeAll = () => stream
    await fill(front, single, 'a', 1)
    await fill(front, single, 'b', 2)
    const keys = cache.invokeAll(['a'].values(), proc)
    assert.equal(await front.get('b'), 2)
    await fill(front, single, 'a', 3)
    stream.emit('end')
    await keys
    assert.equal(front.stats.residentEntries, 1)
    assert.equal((await cache.invokeAll([], proc)).size, 0)
    assert.equal(front.stats.residentEntries, 1)
    assert.equal(await front.get('b'), 2)
    for (const args of [[Filters.always(), proc], [proc]]) {
      const done = cache.invokeAll(...args)
      assert.equal(front.stats.residentEntries, 0)
      await fill(front, single, 'b', 4)
      assert.equal(front.stats.residentEntries, 0)
      stream.emit('error', new Error('lost stream'))
      await assert.rejects(done, /lost stream/)
      assert.equal(front.stats.residentEntries, 0)
      await fill(front, single, 'b', 5)
    }
    const callbacks = hold(cache, 'clear')
    const clear = cache.clear()
    assert.equal(front.stats.residentEntries, 0)
    await fill(front, single, 'b', 6)
    callbacks[0](null)
    await clear
    assert.equal(front.stats.residentBytes, 0)
    await front.close()
  })

  it('isolates POF widths and purges sibling formats for typed and encoded writes', async () => {
    const { cache, single, bytes } = fixture(new PofContext())
    const json = fixture()
    json.cache.fronts = cache.fronts
    const pof = await cache.near()
    const sibling = await json.cache.near()
    await fill(pof, single, 1n, 10)
    const next = new PofFrame(bytes(42))
    for (const [method, send] of [
      ['put', () => cache.set(1, 42)],
      ['put', () => cache.encoded().set(1, next)],
      ['putAll', () => cache.encoded().setAll(new Map([[1, next]]))]
    ]) {
      await fill(pof, single, 1, 11)
      await fill(sibling, json.single, 'other', 12)
      const callbacks = hold(cache, method)
      const done = send()
      assert.equal(sibling.stats.residentEntries, 0)
      assert.equal(pof.stats.residentEntries, 1)
      await fill(sibling, json.single, 'other', 13)
      assert.equal(sibling.stats.residentEntries, 0)
      callbacks[0](null, previous)
      await done
      assert.equal(sibling.stats.residentEntries, 0)
      assert.equal(await pof.get(1n), 10)
    }
    await Promise.all([sibling.close(), pof.close()])
  })

  it('retires sibling formats on the first destroy and ignores late events after recreation', async () => {
    const session = new Session()
    const name = 'test:formats'
    try {
      const json = session.getCache(name)
      const pof = session.getCache(name, 'pof')
      const unrelated = session.getCache('test')
      // The sibling stream cannot deliver its own destroy notification.
      pof.addMapListener = async () => {}
      const sibling = await pof.near()
      json.internalEmitter.emit(event.MapLifecycleEvent.DESTROYED, name)
      assert.ok(pof.destroyed)
      await assert.rejects(sibling.get('a'), /closed/)
      assert.equal(session.activeCacheCount, 1)
      const fresh = session.getCache(name, 'pof')
      pof.emit(event.MapLifecycleEvent.DESTROYED, name)
      pof.emit(event.MapLifecycleEvent.RELEASED, name, 'pof')
      assert.equal(session.getCache(name, 'pof'), fresh)
      assert.equal(session.getCache('test'), unrelated)
    } finally {
      await session.close()
    }
  })

  it('never sends a queued mutation through a released handle', async () => {
    const { cache, single } = fixture()
    let ready
    const front = await cache.near()
    await fill(front, single, 'key', 1)
    cache.client.waitForReady = (_, callback) => { ready = callback }
    const calls = hold(cache, 'put')
    const done = cache.set('key', 2)
    cache.mapEventsHandler = { closeEventStream () {} }
    cache.setupEventHandlers()
    await cache.release()
    ready()
    await assert.rejects(done, /closed/)
    assert.equal(calls.length, 0)
    await assert.rejects(front.get('key'), /closed/)
  })

  it('counts coalesced misses, unique bulk keys and actual resident removals', async () => {
    const { cache, single, bulk, signal, change } = fixture()
    const front = await cache.near()
    const one = front.get('a')
    const all = front.getAll(['b', 'a', 'a'])
    single[0].found(1)
    bulk[0].data('b', null)
    bulk[0].end()
    await Promise.all([one, all])
    await front.getAll(['a', 'a', 'b'])
    const snapshot = front.stats
    assert.ok(Object.isFrozen(snapshot))
    assert.equal(snapshot.misses, 3)
    assert.equal(snapshot.hits, 2)
    assert.equal(snapshot.residentEntries, 2)
    change('unknown')
    change('a')
    change('a')
    assert.equal(front.stats.invalidations, 1)
    signal(event.ListenerLifecycleEvent.RESET)
    signal(event.ListenerLifecycleEvent.RESET)
    await fill(front, single, 'b', 2)
    signal(event.ListenerLifecycleEvent.READY)
    await fill(front, single, 'b', 3)
    await front.close()
    assert.equal(snapshot.invalidations, 0)
    assert.deepEqual(front.stats, {
      hits: 2, misses: 4, bypasses: 1, evictions: 0, expirations: 0, invalidations: 2,
      residentEntries: 0, residentBytes: 0
    })
  })
})
