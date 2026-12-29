/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { on } = require('node:events')
const { createInterface } = require('node:readline')
const { Session, Filters, Extractors, event } = require('../../lib')
const { child, routed, pofTypes } = require('./association')

const cacheName = store => store + '-association-' + randomUUID().replaceAll('-', '')
const entries = rows => Array.from(rows, row => [row.key, row.value])

async function queries (session, format, store, request) {
  const anchors = { string: 'anchor', integer: 1 }
  if (format === 'pof') {
    anchors.long = 1n
    if (store === 'pof') Object.assign(anchors, { child, routed })
  }
  for (const [kind, anchor] of Object.entries(anchors)) {
    const cache = session.getCache(cacheName(store))
    const [part, a, b, c, other] = await request(cache.name, kind, 'plan')
    assert.ok(Number(part) >= 0)
    assert.equal(new Set([a, b, c, other]).size, 4)
    await cache.setAll(new Map([[a, 11], [b, 11], [c, 3], [other, 13]]))
    assert.equal(await cache.has(anchor), false)
    const query = Filters.greater(Extractors.identity(), 10).associatedWith(anchor)
    for (const present of [false, true]) {
      const expected = new Map([[a, 11], [b, 11]])
      if (present) {
        await cache.set(anchor, 14)
        expected.set(anchor, 14)
      }
      for (const keys of [await Array.fromAsync(cache.streamKeys(query)), [...await cache.keys(query)]]) {
        assert.equal(keys.length, expected.size)
        assert.deepEqual(new Set(keys), new Set(expected.keys()))
      }
      for (const rows of [await Array.fromAsync(cache.streamEntries(query)), await cache.entries(query)]) {
        const actual = entries(rows)
        assert.equal(actual.length, expected.size)
        assert.deepEqual(new Map(actual), expected)
      }
      const values = await Array.fromAsync(cache.streamValues(query))
      assert.deepEqual(values.sort((x, y) => x - y), [...expected.values()])
      assert.deepEqual(new Set(await cache.values(query)), new Set(expected.values()))
    }
    await cache.release()
  }
  console.error('Verified ' + Object.keys(anchors).length + ' associated anchors on ' + format + ' to ' + store)
}

async function routing (session, request) {
  const cache = session.getCache(cacheName('pof'))
  const [parent] = await request(cache.name, 'string', 'plan')
  const listener = new event.MapListener()
  const types = event.MapEventType
  const signal = AbortSignal.timeout(20000)
  const events = Object.fromEntries([types.INSERT, types.UPDATE, types.DELETE].map(type => [type, on(listener, type, { signal })]))
  const frame = key => cache.serializer.serialize(key).toString('hex')
  const receive = async type => {
    const { value: [e] } = await events[type].next()
    assert.equal(Buffer.from(e.keyBytes).toString('hex'), frame(e.key))
    return e.key
  }
  const verify = async (kind, key, op, value) => {
    const [bytes, part, natural, got, inside, outside] = await request(cache.name, kind, op)
    assert.equal(bytes, frame(key))
    assert.equal(part, kind === 'child' ? parent : '17')
    assert.notEqual(part, natural)
    assert.deepEqual([got, inside, outside], [String(value), String(value !== null), 'false'])
  }
  const keys = Object.entries({ child, routed })
  for (const [kind, key] of keys) {
    await cache.addMapListener(listener, key)
    await verify(kind, key, 'put', 31)
    assert.deepEqual(await receive(types.INSERT), key)
    assert.equal(await cache.get(key), 31)
  }
  const bulk = await cache.getAll([child, routed])
  assert.equal(bulk.size, 2)
  assert.deepEqual([bulk.get(child), bulk.get(routed)], [31, 31])
  await cache.setAll(new Map([[child, 32], [routed, 32]]))
  assert.deepEqual(new Set([await receive(types.UPDATE), await receive(types.UPDATE)]), new Set([child, routed]))
  for (const [kind, key] of keys) {
    await verify(kind, key, 'check', 32)
    assert.equal(await cache.delete(key), 32)
    assert.deepEqual(await receive(types.DELETE), key)
    await verify(kind, key, 'check', null)
    await cache.set(key, 33)
    assert.deepEqual(await receive(types.INSERT), key)
    await verify(kind, key, 'check', 33)
    await verify(kind, key, 'remove', null)
    assert.deepEqual(await receive(types.DELETE), key)
    assert.equal(await cache.has(key), false)
    await cache.removeMapListener(listener, key)
  }
  assert.equal(await cache.size, 0)
  for (const queue of Object.values(events)) await queue.return()
  console.error('Verified Java association and explicit partition routing on POF storage')
}

async function main () {
  const lines = createInterface({ input: process.stdin })
  const input = lines[Symbol.asyncIterator]()
  async function request (name, kind, op) {
    console.log('INTEROP ROUTE ' + [name, kind, op].join(' '))
    const { value, done } = await input.next()
    assert.ok(!done, 'Missing Java partition response')
    return value.split(' ')
  }
  try {
    for (const format of ['json', 'pof']) {
      const session = new Session({ format, pofTypes })
      try {
        for (const store of ['pof', 'java']) await queries(session, format, store, request)
        if (format === 'pof') await routing(session, request)
      } finally {
        await session.close()
      }
    }
    console.log('INTEROP ROUTE done')
  } finally {
    lines.close()
    process.stdin.unref()
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
