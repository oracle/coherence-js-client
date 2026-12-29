/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { setImmediate: tick } = require('node:timers/promises')
const { describe, it } = require('mocha')
const { Filters, event, pof } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { ViewGeneration } = require('../lib/view-generation')
const { fixture } = require('./view/fixture')

const all = Filters.always()

function keysOnly (serializer) {
  const f = fixture(serializer)
  f.cache.streamViewKeys = f.cache.streamViewEntries
  f.cache.streamViewEntries = () => assert.fail('Unexpected entry scan')
  return { ...f, id: key => f.cache.keySpace.fromKey(key) }
}

describe('Read-only continuous key set', () => {
  it('loads membership without values, falls back for compound JSON keys and detaches iteration', async () => {
    const { cache, id, queries, dirty } = keysOnly()
    const key = { id: 7 }
    cache.read = pass => {
      if (pass === 1) {
        dirty(key)
        dirty(1)
        return [id(1)]
      }
      return [id(key), id('unrelated')]
    }
    const view = await cache.keyView(all)
    assert.equal(queries.length, 2)
    assert.equal(queries[1], queries[0])
    assert.equal(view.size, 1)
    assert.equal(view.metrics.residentBytes, id(key).length)
    assert.equal(Object.isFrozen(view), true)
    for (const name of ['get', 'entries', 'values', 'set', 'delete', 'clear', 'cache']) {
      assert.equal(name in view, false)
    }
    const [copy] = await Array.fromAsync(view)
    copy.id++
    assert.equal(view.has(key), true)
    assert.deepEqual(await Array.fromAsync(view.keys()), [key])
    const cursor = view.keys()
    await Promise.all([view.close(), view.close()])
    await assert.rejects(cursor.next(), /closed/)
    assert.throws(() => view.has(key), /closed/)
    assert.equal(cache.listener, undefined)
  })

  it('keeps committed membership until all chunks complete and rechecks a key changed in flight', async () => {
    const { cache, id, dirty, queries } = keysOnly(new PofContext())
    const staged = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const followUp = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const key = i => new pof.Int16(i)
    cache.read = async function * (pass) {
      if (pass === 1) yield id(key(0))
      if (pass === 2) yield id(key(1))
      if (pass === 3) {
        staged.resolve()
        await resume.promise
      }
      if (pass === 4) {
        followUp.resolve()
        await finish.promise
      }
    }
    const view = await cache.keyView(all, { maxDirtyKeys: 257 })
    for (let i = 0; i < 257; i++) dirty(key(i))
    await staged.promise
    assert.deepEqual(await Array.fromAsync(view), [key(0)])
    dirty(key(0))
    resume.resolve()
    await followUp.promise
    assert.equal(view.metrics.pendingKeys, 1)
    assert.equal(view.metrics.residentBytes, id(key(0)).length + id(key(1)).length)
    assert.equal(view.has(key(0)), true)
    assert.equal(view.has(1), false)
    const cursor = view.keys()
    assert.deepEqual((await cursor.next()).value, key(0))
    finish.resolve()
    await tick()
    assert.deepEqual((await cursor.next()).value, key(1))
    assert.deepEqual(await Array.fromAsync(view), [key(1)])
    assert.deepEqual(queries.map(q => q.keys?.size), [undefined, 256, 1, 1])
    assert.deepEqual(queries[3].keys, new Set([key(0)]))
    assert.equal(view.metrics.residentBytes, id(key(1)).length)
    await view.close()
  })

  it('rejects incomplete or inconsistent results and enforces capacity before opening', async () => {
    for (const problem of ['duplicate', 'unrequested', 'interrupted', 'bytes', 'count']) {
      const { cache, id, dirty } = keysOnly()
      cache.read = function * (pass) {
        if (pass === 1 && problem === 'unrequested') {
          dirty(1)
          return
        }
        yield id(2)
        if (problem === 'interrupted') throw new Error('interrupted')
        yield id(problem === 'duplicate' ? 2 : 3)
      }
      const options = { bytes: { maxBytes: id(2).length }, count: { maxEntries: 1 } }
      const errors = {
        duplicate: /Duplicate key/, unrequested: /Unexpected key/, interrupted: /interrupted/,
        bytes: /byte limit/, count: /entry limit/
      }
      const generation = new ViewGeneration(cache, cache.serializer, cache.internalEmitter, all, options[problem], 'keys')
      await assert.rejects(generation.start(), errors[problem])
      assert.equal(cache.listener, undefined)
    }
  })

  it('invalidates iterators on truncate and closes on cancellation', async () => {
    const { cache, id } = keysOnly()
    cache.read = pass => pass === 1 ? [id('a')] : []
    const controller = new AbortController()
    const view = await cache.keyView(all, { signal: controller.signal })
    const reset = once(view, 'reset')
    const cursor = view.keys()
    cache.internalEmitter.emit(event.MapLifecycleEvent.TRUNCATED)
    assert.throws(() => view.keys(), /not synchronized/)
    await assert.rejects(cursor.next(), /invalidated/)
    assert.equal((await reset)[0].lastCause, 'truncate')
    await view.whenReady()
    assert.equal(view.size, 0)
    controller.abort()
    assert.equal(view.state, 'closed')
    await view.close()
    assert.equal(cache.listener, undefined)
  })
})
