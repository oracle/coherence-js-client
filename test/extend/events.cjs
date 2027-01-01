/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { Session, event, Filters, Extractors, pof } = require('../../lib')

async function until (condition, label) {
  const end = Date.now() + 6000
  while (!await condition()) {
    if (Date.now() >= end) throw new Error('Timed out waiting for ' + label)
    await delay(15)
  }
}

function listen (priming = false) {
  const listener = new event.MapListener({ priming })
  const rows = []
  for (const type of Object.values(event.MapEventType)) {
    listener.on(type, e => rows.push([type, e.key, e.oldValue, e.newValue, e.priming, e.synthetic, e.expired, e.transformed]))
  }
  return { listener, rows }
}

async function subscriptions (reader, writer) {
  const cache = reader.getMap('observed')
  const alias = reader.getCache('observed')
  const other = writer.getCache('observed')
  const all = Filters.always()
  const key = listen()
  const lite = listen()
  const one = listen(true)
  const two = listen(true)
  await cache.addMapListener(lite.listener, 'k', true)
  await other.set('k', 10)
  await until(() => lite.rows.length, 'lite insert')
  assert.deepEqual(lite.rows[0], ['insert', 'k', undefined, undefined, false, false, false, false])
  await cache.addMapListener(key.listener, 'k')
  await alias.addMapListener(key.listener, 'k')
  await cache.addMapListener(key.listener, all)
  await cache.addMapListener(one.listener, 'k')
  await alias.addMapListener(two.listener, 'k')
  await alias.addMapListener(two.listener, 'k')
  await until(() => one.rows.length && two.rows.length, 'two independent primes')
  const prime = ['update', 'k', undefined, 10, true, true, false, false]
  assert.deepEqual(one.rows, [prime])
  assert.deepEqual(two.rows, [prime])
  assert.equal(key.rows.length, 0)
  const projected = []
  const projection = await cache.listenProjected(all, Extractors.identity(), e => projected.push([e.key, e.oldValue, e.newValue]))
  await other.set('k', 11)
  await until(() => key.rows.length && two.rows.length === 2 && projected.length, 'full original and projection')
  const update = ['update', 'k', 10, 11, false, false, false, false]
  assert.deepEqual(one.rows, [prime, update])
  assert.deepEqual(two.rows, [prime, update])
  assert.deepEqual(key.rows, [update])
  assert.deepEqual(projected, [['k', 10, 11]])
  await projection.close()
  await cache.removeMapListener(one.listener, 'k')
  await alias.removeMapListener(key.listener, 'k')
  await other.set('k', 12)
  await until(() => key.rows.length === 2 && two.rows.length === 3, 'remaining owners')
  assert.deepEqual(key.rows[1].slice(2, 4), [11, 12])
  assert.equal(one.rows.length, 2)
  assert.equal(projected.length, 1)
  await cache.removeMapListener(key.listener, Filters.always())
  await cache.removeMapListener(two.listener, 'k')
  await cache.removeMapListener(lite.listener, 'k')
  const ttl = listen()
  await cache.addMapListener(ttl.listener, 'expires')
  await other.set('expires', 42, 250)
  await until(async () => !await other.has('expires') && ttl.rows.length === 2, 'expiry')
  assert.deepEqual(ttl.rows[1], ['delete', 'expires', 42, undefined, false, true, true, false])
  await cache.removeMapListener(ttl.listener, 'expires')
  assert.equal(key.rows.length, 2)
  console.log('PASS Extend lite upgrade, overlapping routes, two primes, old/new, projection, expiry')
}

async function readers (reader, writer) {
  const cache = reader.getCache('readers')
  const other = writer.getCache('readers')
  await other.setAll(new Map([['nullable', null], ['n', 2], ['z', 0]]))
  const near = await cache.near()
  const present = await cache.encoded().near({ mode: 'present' })
  const rows = await near.getAll(['nullable', 'missing', 'n', 'z'])
  assert.equal(rows.size, 3)
  assert.equal(rows.get('nullable'), null)
  assert.equal(rows.get('z'), 0)
  assert.deepEqual((await present.get('nullable')).toBuffer(), pof.encode(null).toBuffer())
  assert.equal(await near.getOrDefault('nullable', 55), null)
  assert.equal(near.stats.hits, 1)
  await other.set('nullable', 42)
  await until(() => near.stats.invalidations && present.stats.invalidations, 'independent near invalidation')
  assert.equal(await near.get('nullable'), 42)
  assert.deepEqual((await present.get('nullable')).toBuffer(), pof.encode(42).toBuffer())
  await cache.encoded().set('nullable', pof.encode(43))
  assert.equal(await near.get('nullable'), 43)
  assert.equal(await near.get('n'), 2)
  await near.close()
  assert.equal(cache.active, true)
  await other.truncate()
  await until(() => present.stats.residentEntries === 0, 'present truncate')
  await other.set('n', 1)
  assert.deepEqual((await present.get('n')).toBuffer(), pof.encode(1).toBuffer())
  await other.destroy()
  await until(() => present.closed && !cache.active, 'remote deactivation')
  assert.equal(await reader.getCache('readers').has('n'), false)
  console.log('PASS Extend typed and encoded fronts, null, present, writes, truncate and remote destroy')
}

async function views (reader, writer) {
  const cache = reader.getCache('views')
  const other = writer.getCache('views')
  const identity = Extractors.identity()
  const predicate = Filters.greater(identity, 5)
  await other.setAll(new Map([['a', 7], ['b', 3]]))
  const entries = await cache.view(predicate)
  const keys = await cache.keyView(predicate)
  const mapped = await cache.projectedView(predicate, n => n + 1)
  const extracted = await cache.extractedView(predicate, identity)
  const writable = await cache.writableView(Filters.always())
  const all = [entries, keys, mapped, extracted, writable]
  assert.ok(all.every(view => view.ready && view.has('a')))
  assert.equal(mapped.get('a'), 8)
  assert.equal(extracted.get('a'), 7)
  await other.set('a', 8)
  await other.set('b', 12)
  await until(() => all.every(v => v.ready && v.has('b')) && entries.get('a') === 8 &&
    mapped.get('a') === 9 && extracted.get('a') === 8, 'entered and within')
  await other.set('a', 0)
  await until(() => all.slice(0, 4).every(v => v.ready && !v.has('a')), 'left')
  assert.equal(await writable.set('b', 14), true)
  await until(() => entries.ready && entries.get('b') === 14, 'guarded write')
  assert.equal(await writable.delete('b'), true)
  await until(() => all.every(v => v.ready && !v.has('b')), 'deleted')
  await other.truncate()
  await until(() => all.every(v => v.ready && v.metrics.resyncCount > 0 && v.size === 0), 'truncate rebuild')
  await other.set('a', 11)
  await until(() => all.every(v => v.ready && v.has('a')), 'rebuilt image')
  await cache.release()
  assert.ok(all.every(v => v.state === 'closed'))
  await Promise.all(all.map(v => v.close()))
  console.log('PASS Extend entry, key, local projection, server extraction, writable and rebuilt views')
}

module.exports = async function exerciseNativeEvents (port) {
  const options = { transport: 'extend', plaintext: true, address: '127.0.0.1:' + port, format: 'pof' }
  const reader = await Session.connect(options)
  let writer
  try {
    writer = await Session.connect(options)
    await subscriptions(reader, writer)
    await readers(reader, writer)
    await views(reader, writer)
  } finally {
    await reader.close()
    await writer?.close()
  }
}
