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
const { event, Filters } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { fixture, json } = require('./view/fixture')

const all = Filters.always()

describe('Locally projected continuous views', () => {
  it('retains only detached results, including null membership and falsy projections', async () => {
    const { cache, row, selectors } = fixture()
    const result = { tags: ['Ada'] }
    const input = { name: 'Ada', data: 'x'.repeat(4096) }
    const values = [input, null, false, 0, '']
    const rows = values.map((value, i) => row(i, value))
    cache.read = () => rows
    const bytes = rows.reduce((n, item) => n + item.identity.length, 0) +
      [result, false, 0, ''].reduce((n, value) => n + json.serialize(value).length, 0)
    const view = await cache.projectedView(all, value => value === input ? result : value, { maxBytes: bytes })
    assert.deepEqual(selectors.map(f => f.mask), [0x14, 0x29])
    assert.equal(view.metrics.residentBytes, bytes)
    assert.equal(view.get(5), undefined)
    assert.equal(view.has(1), true)
    assert.equal(view.get(1), null)
    result.tags.length = 0
    view.get(0).tags.push('changed')
    const [[, copy]] = await Array.fromAsync(view)
    copy.tags[0] = 'modified'
    assert.deepEqual(await Array.fromAsync(view.entries()), [
      [0, { tags: ['Ada'] }], [1, null], [2, false], [3, 0], [4, '']
    ])
    await view.close()
    await assert.rejects(cache.projectedView(all, () => input, { maxBytes: bytes }), /byte limit/)
    assert.equal(cache.listener, undefined)
  })

  it('projects matching rows only and holds the original image until a re-dirtied key is clean', async () => {
    const { cache, row, queries, dirty } = fixture()
    const key = { id: 1 }
    const calls = []
    const staged = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const followUp = Promise.withResolvers()
    const finish = Promise.withResolvers()
    cache.read = async function * (pass) {
      if (pass === 1) yield row(key, 11)
      if (pass === 2) {
        yield row('unrelated', 1000)
        yield row(key, 12)
        staged.resolve()
        await resume.promise
      }
      if (pass === 3) {
        followUp.resolve()
        await finish.promise
        yield row(key, 13)
      }
    }
    const view = await cache.projectedView(all, value => {
      calls.push(value)
      return String(value)
    })
    const bytes = view.metrics.residentBytes
    dirty(key)
    await staged.promise
    dirty(key)
    resume.resolve()
    await followUp.promise
    assert.equal(view.get(key), '11')
    assert.equal(view.metrics.residentBytes, bytes)
    finish.resolve()
    await tick()
    assert.equal(view.get(key), '13')
    dirty(key)
    await tick()
    await tick()
    assert.equal(view.has(key), false)
    assert.equal(view.metrics.residentBytes, 0)
    assert.deepEqual(calls, [11, 12, 13])
    assert.ok(queries.every(q => q === queries[0]))
    await view.close()
  })

  it('reuses the projection after a truncate and keeps typed identities and binary results detached', async () => {
    const { cache, row, dirty, queries } = fixture(new PofContext())
    cache.read = pass => pass === 2 ? [row(1n, 'xxx')] : [row(1n, 'long'), row(1, 'i')]
    const view = await cache.projectedView(all, value => Buffer.of(value.length))
    assert.equal(view.get(1)[0], 1)
    view.get(1n).fill(0)
    const cursor = view.entries()
    assert.equal(view.get(1n)[0], 4)
    dirty(1n)
    await tick()
    await tick()
    assert.deepEqual(queries[1].keys, new Set([1n]))
    assert.equal(view.get(1n)[0], 3)
    cache.internalEmitter.emit(event.MapLifecycleEvent.TRUNCATED)
    await assert.rejects(cursor.next(), /invalidated/)
    await view.whenReady()
    assert.equal(view.get(1n)[0], 4)
    assert.equal(view.metrics.resyncCount, 1)
    await view.close()
  })

  it('rejects a missing function before subscribing and invalid output before publication', async () => {
    const { cache, row, selectors } = fixture()
    await assert.rejects(cache.projectedView(all, null), /projection function/)
    assert.equal(selectors.length, 0)
    cache.read = () => [row(1, 12)]
    for (const project of [() => undefined, async () => 1, async () => { throw new Error('async') },
      () => Number.NaN, () => ({ lost: undefined }), () => new Date()]) {
      await assert.rejects(cache.projectedView(all, project), /View projection failed/)
      assert.equal(cache.listener, undefined)
    }
  })

  it('reprojects on periodic verification and cancels a projection during bootstrap', async () => {
    const { cache, row } = fixture()
    cache.read = pass => [row('a', pass)]
    const view = await cache.projectedView(all, n => n * 2, { verifyIntervalMillis: 25 })
    assert.equal(view.get('a'), 2)
    const [metrics] = await once(view, 'reset')
    assert.equal(metrics.lastCause, 'verification')
    await view.whenReady()
    assert.equal(view.get('a'), 4)
    await view.close()

    const controller = new AbortController()
    const calls = []
    cache.read = () => [row('b', 10), row('c', 11)]
    const opening = cache.projectedView(all, n => {
      calls.push(n)
      controller.abort(new Error('cancelled by caller'))
      return n
    }, { signal: controller.signal })
    await assert.rejects(opening, /cancelled by caller/)
    assert.deepEqual(calls, [10])
    assert.equal(cache.listener, undefined)
  })

  it('withdraws a failed multi-chunk projection until a complete replacement succeeds', async () => {
    const { cache, row, dirty, queries } = fixture()
    const problem = new Error('invalid score')
    const calls = []
    const reloading = Promise.withResolvers()
    const resume = Promise.withResolvers()
    cache.read = async function * (pass) {
      yield pass === 3 ? row(256, 33) : row(0, 11 * pass)
      if (pass === 4) {
        reloading.resolve()
        await resume.promise
        yield row(256, 55)
      }
    }
    const view = await cache.projectedView(all, value => {
      calls.push(value)
      if (value === 33) {
        assert.equal(view.get(0), '11')
        throw problem
      }
      return String(value)
    }, { maxDirtyKeys: 257 })
    const reset = once(view, 'reset')
    for (let i = 0; i < 257; i++) dirty(i)
    const [metrics] = await reset
    assert.equal(metrics.state, 'recovering')
    assert.equal(metrics.lastCause, 'projection')
    assert.equal(metrics.residentEntries, 0)
    await reloading.promise
    assert.throws(() => view.get(0), /not synchronized/)
    assert.equal(view.metrics.residentBytes, 0)
    assert.deepEqual(queries.map(q => q.keys?.size), [undefined, 256, 1, undefined])
    resume.resolve()
    await view.whenReady()
    assert.equal(view.metrics.resyncCount, 1)
    assert.deepEqual(calls, [11, 22, 33, 44, 55])
    assert.deepEqual(await Array.fromAsync(view), [[0, '44'], [256, '55']])
    await view.close()
    assert.equal(cache.listener, undefined)
  })

  it('rejects an initial callback failure with its original cause and no retries', async () => {
    const { cache, row, queries } = fixture()
    const problem = new Error('invalid score')
    cache.read = () => [row('a', 11)]
    await assert.rejects(cache.projectedView(all, () => { throw problem }), error => error.cause === problem)
    assert.equal(queries.length, 1)
    assert.equal(cache.listener, undefined)
  })
})
