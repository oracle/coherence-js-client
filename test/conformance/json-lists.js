/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { isDeepStrictEqual } = require('node:util')
const { Session, event, UncertainMutationError } = require('../../lib')
const { PofSerializer } = require('../../lib/pof')

// Only the exact stock images observed with oracle/coherence#233 can report
// this known issue. Any new image (even the same tag) must pass normally.
const unknown = '2 UNKNOWN: internal gRPC request failed'
const serializationError = '2 UNKNOWN: Caught an exception while serializing or deserializing: ' +
  'Failed to serialize object of type class java.lang.Object'
const imagePrefix = 'phx.ocir.io/odx-stateservice/coherence-ce@sha256:'
const affected = new Map([
  [imagePrefix + 'a136146c4f6fdda24c6c9ee1991bce85db15560f1b2e8540e7843a968aa61cf4', serializationError], // 14.1.2-0-10
  [imagePrefix + '3007be528ba4848dd607199dad4c056181e1a694242aeea348ee71893d46fd4d', serializationError], // 15.1.1-0-6
  [imagePrefix + '51b09f5083d1e5766cbf112b2088506fa11ecf124f73ac539255f60809199982', unknown], // 26.1.0-0-0
  [imagePrefix + 'a8df1e7979d7c79893b985c24fcf513c1a28631532cb9f2f9a50008b80fc6325', unknown], // 26.10
  [imagePrefix + 'dae8548e39a33606379f86a3ccdd90700fc3d9772a578d6619dacc9b751d42f1', unknown] // 27.01-SNAPSHOT
])

const first = [1, 2]
const second = [3, 2]
const marker = ['update', 31, 32]
const full = [
  ['insert', null, first], ['update', first, second], ['update', second, 31], marker
]
const expected = {
  get: first, single: { a: first }, mixed: { a: first, b: 7 }, previous: first, removed: second,
  full, key: full, shared: full, near: first
}

function classify (service, image, result) {
  const error = affected.get(image)
  const issue233 = {
    get: error, single: {}, mixed: { b: 7 }, previous: error, removed: error,
    full: [marker], key: [marker], shared: [marker], near: 32
  }
  if (service === 'pof' && error && isDeepStrictEqual(result, issue233)) {
    return 'known-issue-233'
  }
  assert.deepEqual(result, expected)
  return 'passed'
}

// Capture only this specific v0 conversion failure. Check the side effect
// independently, including when the proxy failed to return the previous value.
async function observe (operation) {
  try {
    return await operation
  } catch (error) {
    const original = error instanceof UncertainMutationError ? error.cause : error
    if (original?.code === 2 && [unknown, serializationError].includes(original.message)) return original.message
    throw error
  }
}

async function reads (source, cache, service, reader) {
  async function stored (list) {
    assert.equal(await cache.has('a'), true)
    if (service === 'pof') {
      const frame = await reader.getCache(cache.name, 'pof').encoded().get('a')
      const root = new PofSerializer().deserialize(frame.toBuffer())
      assert.equal(root.type, 'List')
      assert.deepEqual(root.value.map(item => item.value), list)
    } else {
      assert.deepEqual(await cache.get('a'), list)
    }
  }
  assert.equal(await source.set('a', first), null)
  await stored(first)
  const get = await observe(cache.get('a'))
  await source.set('b', 7)
  const single = Object.fromEntries(await cache.getAll(['a']))
  const mixed = Object.fromEntries(await cache.getAll(['a', 'b']))
  const previous = await observe(source.set('a', second))
  await stored(second)
  const removed = await observe(source.delete('a'))
  assert.equal(await cache.has('a'), false)
  assert.equal(await cache.get('b'), 7)
  return { get, single, mixed, previous, removed }
}

async function waitFor (test) {
  const end = performance.now() + 5000
  while (!test()) {
    if (performance.now() >= end) throw new Error('Missing JSON list event or same-key marker')
    await delay(5)
  }
}

function changesForA (rows) {
  return rows.map(([type, change]) => {
    assert.equal(change?.key, 'a')
    return [type, change.oldValue, change.newValue]
  })
}

async function listen (source, cache, { key, lite = false, front = false }) {
  const rows = []
  const listener = new event.MapListener()
  for (const type of Object.values(event.MapEventType)) {
    listener.on(type, change => rows.push([type, change]))
  }
  listener.on(event.ListenerLifecycleEvent.RESET, () => rows.push(['reset']))
  const near = front && await cache.near({ maxEntries: 8 })
  try {
    await cache.addMapListener(listener, key, lite)
    await source.set('a', first)
    await source.setAll(new Map([['a', second]]))
    await source.setAll(new Map([['a', 31]]))
    assert.equal(await source.set('a', 32), 31)
    // The same-key marker proves the stream caught up even on servers
    // that drop all changes with a list on either side.
    await waitFor(() => lite ? rows.length >= 4 : rows.some(([, e]) => e?.newValue === 32))
    const changes = changesForA(rows)
    if (lite) assert.deepEqual(changes, full.map(([type]) => [type, null, null]))
    const local = near && await checkInvalidation(source, near, rows, lite)
    return { changes, local }
  } finally {
    await cache.removeMapListener(listener, key)
    if (near) await near.close()
  }
}

async function checkInvalidation (source, near, rows, lite) {
  assert.equal(await near.get('a'), 32)
  const before = near.stats
  const count = rows.length
  assert.equal(await source.set('a', first), 32)
  // Check that delivery is still active even when a list event was lost.
  await source.set('other', 73)
  await waitFor(() => rows.some(([, e]) => e?.key === 'other'))
  if (count === full.length) await waitFor(() => rows.some(([, e], i) => i >= count && e?.key === 'a'))
  const local = await observe(near.get('a'))
  if (local === 32) {
    assert.equal(near.stats.hits, before.hits + 1)
  } else {
    assert.equal(near.stats.invalidations, before.invalidations + 1)
  }
  await source.setAll(new Map([['a', 81]]))
  await source.set('a', 82)
  await waitFor(() => lite ? rows.length >= count + 4 : rows.some(([, e]) => e?.newValue === 82))
  checkTail(rows.slice(count), lite, local)
  assert.equal(await near.get('a'), 82)
  return local
}

function checkTail (tail, lite, local) {
  const other = tail.filter(([, e]) => e?.key === 'other')
  assert.equal(other.length, 1)
  assert.equal(other[0][0], 'insert')
  assert.equal(other[0][1].newValue, lite ? null : 73)
  const changes = changesForA(tail.filter(([, e]) => e?.key !== 'other'))
  if (lite) {
    assert.deepEqual(changes, Array(3).fill(['update', null, null]))
    return
  }
  const last = ['update', 81, 82]
  assert.deepEqual(changes, local === 32 ? [last] : [['update', 32, first], ['update', first, 81], last])
}

async function run (service) {
  const reader = new Session({ format: 'json' })
  const writer = new Session({ format: 'json' })
  const start = performance.now()
  const report = { scenario: 'json-lists', service, protocol: 'v0', format: 'json' }
  const pair = () => {
    const name = service + '-lists-' + randomUUID()
    return [writer.getCache(name), reader.getCache(name)]
  }
  try {
    const observed = await reads(...pair(), service, reader)
    report.observed = observed
    observed.full = (await listen(...pair(), {})).changes
    observed.key = (await listen(...pair(), { key: 'a' })).changes
    await listen(...pair(), { lite: true })
    const shared = await listen(...pair(), { front: true })
    observed.shared = shared.changes
    observed.near = shared.local
    const lite = await listen(...pair(), { lite: true, front: true })
    assert.deepEqual(lite.local, observed.get)
    report.status = classify(service, process.env.CE_IMAGE_DIGEST, observed)
    if (report.status !== 'passed') {
      console.error('Known JSON list conversion failure on POF storage. See https://github.com/oracle/coherence/issues/233')
    }
  } catch (error) {
    report.status = 'failed'
    report.error = error.message
    throw error
  } finally {
    await Promise.all([reader.close(), writer.close()])
    console.log(JSON.stringify({ ...report, ok: report.status === 'passed', ms: performance.now() - start }))
  }
}

if (require.main === module) {
  run('java').then(() => run('pof')).catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}

module.exports = { classify, observe }
