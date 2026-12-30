/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { setImmediate: tick } = require('node:timers/promises')
const { describe, it } = require('mocha')
const { event, Filters, ViewCapacityError } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { fixture, json } = require('./view/fixture')

const all = Filters.always()
const identity = value => value

async function settle (view) {
  while (view.metrics.pendingKeys) await tick()
}

describe('Local projected view indexes', () => {
  it('distinguishes POF widths, bytes and null with detached keys and no extra query', async () => {
    const { cache, row, selectors, queries } = fixture(new PofContext())
    cache.read = () => [
      row(1, 1), row(1n, 1), row(2, 1n), row(Buffer.of(5), null), row(3, Buffer.of(0, 255))
    ]
    const view = await cache.projectedView(all, identity)
    const index = view.index()
    assert.equal(index.generation, 1)
    assert.equal(index.residentBytes, view.metrics.residentBytes)
    assert.deepEqual(new Set(index.keys(1)), new Set([1, 1n]))
    assert.deepEqual(index.keys(1n), [2])
    assert.deepEqual(index.keys(Buffer.of(0, 255)), [3])
    assert.deepEqual(index.keys(Buffer.of(0, 254)), [])
    const matches = index.keys(null)
    assert.ok(Object.isFrozen(matches))
    matches[0][0] = 0
    assert.deepEqual(index.keys(null), [Buffer.of(5)])
    assert.equal(queries.length, 1)
    assert.equal(selectors.length, 2)
    await view.close()
    assert.ok(index.closed)
    assert.equal(index.residentBytes, 0)
    assert.throws(() => index.keys(1), /closed/)
  })

  it('charges repeated rows at final batch size, then retires only the overflowing index', async () => {
    const { cache, row, dirty } = fixture()
    cache.read = pass => pass === 1 ? [row('a', 11), row('b', 21)] : [row('c', pass === 2 ? 31 : 123)]
    const view = await cache.projectedView(all, n => n < 100 ? 1 : n)
    const maxBytes = 2 * (row('a', 1).identity.length + json.serialize(1).length)
    assert.equal(view.metrics.residentBytes, maxBytes)
    for (const size of [-1, 0, 1.5]) assert.throws(() => view.index({ maxBytes: size }), /limit/)
    assert.throws(() => view.index({ maxBytes: maxBytes - 1 }), ViewCapacityError)
    const exact = view.index({ maxBytes })
    const sibling = view.index()
    dirty('c')
    dirty('b')
    await settle(view)
    assert.deepEqual(new Set(exact.keys(1)), new Set(['a', 'c']))
    assert.equal(exact.residentBytes, maxBytes)
    dirty('c')
    await settle(view)
    assert.equal(exact.closed, true)
    assert.equal(exact.residentBytes, 0)
    assert.throws(() => exact.keys(1), ViewCapacityError)
    assert.deepEqual(sibling.keys(1), ['a'])
    assert.deepEqual(sibling.keys(123), ['c'])
    assert.equal(sibling.residentBytes, view.metrics.residentBytes)
    sibling.close()
    sibling.close()
    assert.throws(() => sibling.keys(123), /closed/)
    assert.equal(view.get('c'), 123)
    await view.close()
  })

  it('attaches to the committed image mid-repair and moves buckets before delivery', async () => {
    const { cache, row, dirty } = fixture()
    const staged = Promise.withResolvers()
    const resume = Promise.withResolvers()
    cache.read = async function * (pass) {
      if (pass === 1) yield row(0, 10)
      if (pass === 2) yield row(0, 20)
      if (pass === 3) {
        staged.resolve()
        await resume.promise
        dirty(0)
        yield row(256, 30)
      }
      if (pass === 4) yield row(0, 40)
    }
    const view = await cache.projectedView(all, identity)
    for (let key = 0; key < 257; key++) dirty(key)
    await staged.promise
    const index = view.index()
    const stream = view.changes()
    assert.deepEqual(index.keys(10), [0])
    assert.equal((await stream.next()).value.newValue, 10)
    assert.equal((await stream.next()).value.kind, 'synchronized')
    assert.equal(index.residentBytes, view.metrics.residentBytes)
    resume.resolve()
    assert.equal((await stream.next()).value.newValue, 30)
    assert.deepEqual(index.keys(30), [256])
    assert.deepEqual(index.keys(20), [])
    const update = (await stream.next()).value
    assert.equal(update.oldValue, 10)
    assert.equal(update.newValue, 40)
    assert.deepEqual(index.keys(40), [0])
    assert.deepEqual(index.keys(10), [])
    await view.close()
  })

  it('invalidates the entire index on a failed final chunk and requires an explicit rebuild', async () => {
    const { cache, row, dirty } = fixture()
    cache.read = pass => pass === 3 ? [row(256, -1)] : [row(0, pass)]
    const view = await cache.projectedView(all, n => {
      if (n < 0) throw new Error('failed projection')
      return n
    })
    const index = view.index()
    const changes = view.changes()
    await changes.next()
    await changes.next()
    for (let i = 0; i < 257; i++) dirty(i)
    assert.equal((await changes.next()).value.kind, 'reset')
    assert.throws(() => index.keys(2), /invalidated/)
    assert.throws(() => view.index(), /not synchronized/)
    await view.whenReady()
    const fresh = view.index()
    assert.equal(fresh.generation, index.generation + 1)
    assert.deepEqual(fresh.keys(4), [0])
    assert.throws(() => index.keys(4), /invalidated/)
    await view.close()
  })

  it('rejects lossy probes without disturbing lookups or changing membership', async () => {
    const { cache, row } = fixture()
    cache.read = () => [row('k', { n: 1 })]
    const view = await cache.projectedView(all, identity)
    const index = view.index()
    for (const invalid of [undefined, Number.NaN, { n: 1, omitted: undefined }, Promise.resolve(1)]) {
      assert.throws(() => index.keys(invalid), TypeError)
    }
    assert.deepEqual(index.keys({ n: 1 }), ['k'])
    assert.deepEqual(index.keys(null), [])
    await view.close()
  })

  for (const field of ['key', 'result']) {
    it('rejects a stale lookup after a reset inside the ' + field + ' codec', async () => {
      let invalidate
      const codec = Object.create(json)
      const decode = field === 'key' ? 'deserializeKey' : 'deserialize'
      codec[decode] = bytes => {
        const decoded = json[decode](bytes)
        if (decoded === field) invalidate?.()
        return decoded
      }
      const { cache, row } = fixture(codec)
      cache.read = () => [row('key', 'result')]
      const view = await cache.projectedView(all, identity)
      const index = view.index()
      invalidate = () => cache.internalEmitter.emit(event.MapLifecycleEvent.TRUNCATED)
      assert.throws(() => index.keys('result'), /invalidated/)
      assert.ok(index.closed)
      await view.close()
    })
  }
})
