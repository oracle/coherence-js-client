/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter, getEventListeners, once } = require('node:events')
const { describe, it } = require('mocha')
const { event, filter, Filters, Extractors, util } = require('../lib')
const { KeySpace } = require('../lib/key-identity')
const { NamedCacheClient } = require('../lib/named-cache-client')
const { MapEventResponse } = require('../lib/grpc/messages_pb')
const { PofContext } = require('../lib/pof-context')

const always = Filters.always()
const json = new util.JSONSerializer()

function fixture (serializer = json) {
  const selectors = []
  const queries = []
  const cache = Object.assign(Object.create(NamedCacheClient.prototype), {
    internalEmitter: new EventEmitter(),
    keySpace: new KeySpace(serializer),
    serializer,
    async addMapListener (listener, selector) {
      selectors.push(selector)
      this.listener = listener
    },
    async detachView (listener) {
      assert.equal(listener, this.listener)
      this.listener = undefined
    },
    async * streamEntries (query, signal) {
      queries.push(query)
      yield * this.read(queries.length, signal)
    },
    read: () => []
  })
  const row = (key, value) => ({ identity: cache.keySpace.fromKey(key), valueBytes: serializer.serialize(value) })
  const notify = bytes => {
    const change = new MapEventResponse().setId(2).setKey(bytes).setNewvalue(Buffer.of(21, 123))
    cache.listener.emit('update', new event.MapEvent(cache, change, serializer))
  }
  const dirty = key => notify(serializer.serialize(key))
  return { cache, selectors, queries, row, dirty, notify }
}

describe('Filtered view generation', () => {
  it('rejects invalid limits and unsupported or nested query controls before subscribing', async () => {
    const { cache, selectors } = fixture()
    class Paging extends filter.Filter { constructor () { super('filter.LimitFilter') } }
    const cycle = Filters.not(always)
    cycle.filter = cycle
    for (const predicate of [new Paging(), always.forKeys(new Set(['a'])), always.associatedWith('a'),
      Filters.not(always.and(Filters.event(always))), cycle]) {
      await assert.rejects(cache.bootstrapView(predicate), /view predicate/i)
    }
    for (const options of [{ maxEntries: -1 }, { maxBytes: Infinity }, { timeoutMillis: 0 }, { maxDirtyKeys: 1.5 }]) {
      await assert.rejects(cache.bootstrapView(always, options), /limit/)
    }
    await assert.rejects(cache.bootstrapView(always, { signal: AbortSignal.abort() }), /abort/i)
    assert.equal(selectors.length, 0)
  })

  for (const serializer of [json, new PofContext()]) {
    it('captures one immutable ' + serializer.format + ' predicate and owns the result', async () => {
      const { cache, selectors, queries, row, dirty } = fixture(serializer)
      const wire = (kind, value) => serializer.serializeControl?.(kind, value) ?? serializer.serialize(value)
      const predicate = Filters.greater(Extractors.identity(), 10).and(Filters.not(Filters.never()))
      const query = wire('filter', predicate)
      const nested = wire('filter', predicate.forKeys(new Set(['a'])))
      const expected = [0x14, 0x29].map(mask => wire('event', Filters.event(predicate, mask)))
      const found = row('a', 15)
      cache.read = pass => {
        if (pass === 1) {
          dirty('a')
          dirty('a')
          return []
        }
        return [found]
      }
      const loading = cache.bootstrapView(predicate, { maxDirtyKeys: 1 })
      predicate.filters[0].value = 99
      const view = await loading
      assert.deepEqual(selectors.map(s => wire('event', s)), expected)
      assert.deepEqual(queries.map(q => wire('filter', q)), [query, nested])
      found.valueBytes.fill(0)
      assert.deepEqual([...view.entries()], [['a', 15]])
      await view.close()
      await view.close()
      assert.throws(() => [...view.entries()], /closed/)
    })
  }

  it('normalizes equivalent JSON string spellings without accepting invalid wire keys', async () => {
    const { cache, queries, notify, row } = fixture()
    const escaped = Buffer.from('\x15"\\ud83e\\udd41"')
    cache.read = pass => {
      if (pass === 1) notify(escaped)
      return [row('🥁', pass)]
    }
    const view = await cache.bootstrapView(always)
    assert.deepEqual(queries[1].keys, new Set(['🥁']))
    assert.deepEqual([...view.entries()], [['🥁', 2]])
    for (const bytes of [Buffer.of(21, 34, 255, 34), Buffer.from('"🥁"'), Buffer.from('\x151.0')]) {
      assert.throws(() => cache.keySpace.fromBytes(bytes), /round-trip/)
    }
    notify(Buffer.from('\x151.0'))
    assert.throws(() => [...view.entries()], /round-trip/)
    await view.close()
  })

  it('restricts POF Integer, Long and Boolean independently and preserves present nulls', async () => {
    const { cache, queries, row, dirty } = fixture(new PofContext())
    cache.read = pass => {
      if (pass === 1) {
        for (const key of [true, 1, 1n, false]) dirty(key)
        return [row(false, 7)]
      }
      return [row(true, false), row(1, null), row(1n, 0)]
    }
    const view = await cache.bootstrapView(always)
    assert.deepEqual(queries[1].keys, new Set([true, 1, 1n, false]))
    assert.deepEqual([...view.entries()], [[true, false], [1, null], [1n, 0]])
    await view.close()
  })

  it('narrows a full rescan to requested identities for unsupported nested keys', async () => {
    const { cache, queries, row, dirty } = fixture()
    cache.read = pass => {
      if (pass === 1) {
        dirty({ id: 8 })
        dirty('gone')
        return [row('stable', 1), row('gone', 2)]
      }
      return [row('stable', 99), row({ id: 8 }, { count: 3 }), row('unrelated', 4)]
    }
    const view = await cache.bootstrapView(always)
    assert.equal(queries[1], queries[0])
    const copy = [...view.entries()]
    copy[1][0].id++
    copy[1][1].count++
    assert.deepEqual([...view.entries()], [['stable', 1], [{ id: 8 }, { count: 3 }]])
    await view.close()
  })

  for (const [problem, expected] of [
    ['partial', /interrupted/], ['duplicate', /Duplicate/], ['unsolicited', /Unexpected/], ['missing', /Missing value/]
  ]) {
    it('rejects ' + problem + ' recheck data without retry or publication', async () => {
      const { cache, queries, row, dirty } = fixture()
      cache.read = function * (pass) {
        if (pass === 1) {
          dirty('a')
          yield row('a', 12)
          return
        }
        yield row('a', 17)
        if (problem === 'partial') throw new Error('interrupted')
        if (problem === 'duplicate') yield row('a', 99)
        if (problem === 'unsolicited') yield row('b', 42)
        if (problem === 'missing') yield { ...row('b', null), valueBytes: Buffer.alloc(0) }
      }
      await assert.rejects(cache.bootstrapView(always), expected)
      assert.equal(queries.length, 2)
      assert.equal(cache.listener, undefined)
    })
  }

  it('bounds retained entries, bytes, queued keys and keys in flight', async () => {
    for (const options of [{ maxEntries: 1 }, { maxBytes: 1 }, { maxDirtyKeys: 1 }]) {
      const { cache, row, dirty } = fixture()
      cache.read = pass => {
        dirty('a')
        if (pass === 2) dirty('b')
        return [row('a', 4), row('b', 5)]
      }
      await assert.rejects(cache.bootstrapView(always, options), /limit exceeded/)
      assert.equal(cache.listener, undefined)
    }
  })

  it('cancels an interrupted read and retires the generation before consuming any late row', async () => {
    for (const cause of ['abort', 'timeout', event.ListenerLifecycleEvent.RESET, ...Object.values(event.MapLifecycleEvent)]) {
      const { cache, row } = fixture()
      const controller = new AbortController()
      let finished = false
      cache.read = async function * (_, signal) {
        try {
          yield row('first', 1)
          const cancelled = once(signal, 'abort')
          if (cause === 'abort') controller.abort(new Error('stop'))
          else if (cause !== 'timeout') cache.internalEmitter.emit(cause)
          await cancelled
          yield row('stale', 2)
        } finally {
          finished = true
        }
      }
      const timeoutMillis = cause === 'timeout' ? 30 : 1000
      await assert.rejects(cache.bootstrapView(always, { signal: controller.signal, timeoutMillis }), /invalidated|stop|timed out/)
      assert.equal(finished, true)
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
      assert.equal(cache.internalEmitter.eventNames().length, 0)
      assert.equal(cache.listener, undefined)
    }
  })
})
