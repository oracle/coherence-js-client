/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Session, Filters, Extractors, event } = require('../../lib')
const { Listeners } = require('../../lib/internal/extend/listeners')
const { Peer } = require('../../lib/internal/extend/peer')
const { PofSerializer } = require('../../lib/pof')
const { FrameReader, prefix } = require('../../lib/internal/extend/protocol')
const wire = new PofSerializer()
const collect = async rows => { const all = []; for await (const row of rows) all.push(row); return all }

module.exports = async (reader, port, [missing, anchor]) => {
  const cache = reader.getCache('available')
  const writer = await Session.connect({ transport: 'extend', format: 'pof', plaintext: true, address: '127.0.0.1:' + port })
  const other = writer.getCache('available')
  const listener = new event.MapListener()
  const original = Peer.prototype.call
  const dispatch = Listeners.prototype.dispatch
  const observations = []
  Listeners.prototype.dispatch = function (change) {
    observations.push({ event: change.id, filters: change.filters.map(String) })
    return dispatch.call(this, change)
  }
  let view, release, pending
  try {
    assert.equal(await other.has(missing), false)
    assert.equal(await other.has('nullable'), true)
    assert.equal(await other.get('nullable'), null)
    assert.equal(await other.get(anchor), 'anchor')
    await other.set(42, 'int'); await other.set(42n, 'long')
    const selected = new Set([missing, 'nullable', 42, 42n])
    for (const [predicate, expected] of [[Filters.always(), new Set(['nullable', 42, 42n])], [Filters.isNull(Extractors.identity()), new Set(['nullable'])]]) {
      const restriction = predicate.forKeys(selected)
      assert.deepEqual(new Set(await collect(cache.streamKeys(restriction))), expected)
      assert.deepEqual(new Set(await collect(await cache.keys(restriction))), expected)
      assert.deepEqual(new Set((await collect(cache.streamEntries(restriction))).map(e => e.key)), expected)
    }
    await cache.addMapListener(listener, 'nullable')
    for (const mode of ['keys', 'extracted']) {
      await other.set('nullable', null)
      const blocked = Promise.withResolvers()
      release = Promise.withResolvers()
      let first = true; let repairs = 0
      Peer.prototype.call = function (channel, build, limit, mutation) {
        let initial = false
        return original.call(this, channel, (...args) => {
          const request = build(...args)
          const raw = new FrameReader().push(request.bytes)
          const [, offset] = prefix(raw)
          const msg = wire.deserializeRaw(raw.subarray(offset))
          if (msg.typeId === 41) {
            const fields = new Map(msg.fields)
            observations.push({ mode, query: fields.get(1).typeId, keyOnly: fields.get(2)?.value === true, cookie: fields.has(3) })
            if (first) {
              assert.equal(fields.get(2)?.value, true)
              if (mode === 'keys') { first = false; initial = true }
            }
            else if (fields.get(1).typeId === 72) {
              assert.equal(fields.has(2), false, 'dirty membership requires actual entries')
              repairs++
            } else assert.equal(fields.get(2)?.value, true, 'initial continuation remains keys-only')
          }
          // An extracted image has a membership preflight and then an
          // extraction. Hold the completed extraction, so the deletion tests
          // dirty repair rather than an intentionally inconsistent bootstrap.
          if (msg.typeId === 55 && mode === 'extracted' && first) { first = false; initial = true }
          return request
        }, limit, mutation).then(async result => {
          if (initial) { blocked.resolve(); await release.promise }
          return result
        })
      }
      pending = mode === 'keys' ? cache.keyView(Filters.always(), { timeoutMillis: 6000 })
        : cache.extractedView(Filters.always(), Extractors.identity(), { timeoutMillis: 6000 })
      pending.catch(() => {})
      await Promise.race([blocked.promise, pending.then(() => { throw new Error('initial scan was not held') })])
      const deleted = once(listener, event.MapEventType.DELETE, { signal: AbortSignal.timeout(6000) })
      await other.delete('nullable')
      await deleted // Internal view invalidations precede this application callback.
      release.resolve()
      view = await pending; pending = undefined
      assert.ok(repairs > 0, 'the deleted member requires a restricted repair: ' + JSON.stringify(observations))
      assert.equal(view.has('nullable'), false)
      assert.equal(view.has(missing), false)
      assert.equal(view.has(anchor), true)
      assert.equal(view.has(42), true); assert.equal(view.has(42n), true)
      if (mode === 'extracted') { assert.equal(view.get(42), 'int'); assert.equal(view.get(42n), 'long') }
      await view.close(); view = undefined
      Peer.prototype.call = original
    }
    console.log('PASS restricted keys and dirty key/extracted repair; Java same-partition discriminator', missing, anchor)
  } finally {
    release?.resolve()
    if (pending) await pending.then(v => v.close(), () => {})
    await view?.close()
    Peer.prototype.call = original
    Listeners.prototype.dispatch = dispatch
    await cache.removeMapListener(listener, 'nullable')
    await writer.close()
  }
}
