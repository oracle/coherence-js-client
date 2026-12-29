/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { setTimeout: delay } = require('node:timers/promises')
const { it } = require('mocha')
const { Session, Filters } = require('../../lib')
const { Account, accountType } = require('./account')
const { scores } = require('../view/scenarios')
const { duringGap } = require('../view/recovery')
const readManifest = require('./manifest')

const { events } = readManifest(readFileSync(process.env.S1_MANIFEST)).view

async function until (test) {
  const deadline = performance.now() + 5000
  while (!test() && performance.now() < deadline) await delay(5)
  assert.ok(test())
}

async function transitions (cache, source) {
  const initial = new Map()
  const expected = new Set()
  for (const [i, row] of events.entries()) {
    if (row.old !== null) initial.set(String(i), row.old)
    if (row.new > 10) expected.add(String(i))
  }
  await source.setAll(initial)
  const masks = []
  const add = cache.addMapListener.bind(cache)
  cache.addMapListener = (listener, selector, lite, signal) => {
    masks.push([selector.mask, lite])
    return add(listener, selector, lite, signal)
  }
  const changes = new Set()
  const scan = cache.streamViewKeys.bind(cache)
  cache.streamViewKeys = (filter, signal) => {
    for (const key of filter.keys ?? []) changes.add(key)
    return scan(filter, signal)
  }
  const view = await cache.keyView(scores)
  try {
    assert.deepEqual(masks, [[0x14, true], [0x09, true]])
    assert.deepEqual(new Set(await Array.fromAsync(view)), new Set(await Array.fromAsync(source.streamKeys(scores))))
    for (const [i, row] of events.entries()) {
      if (row.new === null) await source.delete(String(i))
      else await source.set(String(i), row.new)
    }
    // A trailing insert fences delivery of the final within-predicate update.
    await source.set('barrier', 42)
    await until(() => view.has('barrier') && !view.metrics.pendingKeys)
    expected.add('barrier')
    assert.deepEqual(new Set(await Array.fromAsync(view.keys())), expected)
    assert.deepEqual(new Set(await Array.fromAsync(source.streamKeys(scores))), expected)
    const changed = events.flatMap((row, i) => (row.old > 10) !== (row.new > 10) ? [String(i)] : [])
    assert.deepEqual(changes, new Set([...changed, 'barrier']))
    assert.equal(view.metrics.resyncCount, 0)
    const cursor = view.keys()
    await cursor.next()
    await duringGap(cache, view, async () => {
      await assert.rejects(cursor.next(), /invalidated/)
      await source.delete('barrier')
      await source.set('missed', 13)
    })
    expected.delete('barrier')
    expected.add('missed')
    assert.equal(view.metrics.resyncCount, 1)
    assert.deepEqual(new Set(await Array.fromAsync(view)), expected)
    await source.set('ttl', 11, 1000)
    await until(() => view.has('ttl'))
    await until(() => !view.has('ttl'))
    assert.equal(await source.has('ttl'), false)
  } finally {
    await view.close()
  }
}

async function membership (cache, source, format) {
  await source.clear()
  // The POF observer has no Account binding. It must never decode the value.
  const large = 'x'.repeat(2048)
  await source.set('large', format === 'pof' ? new Account(large, 42n, 'EUR') : large)
  await source.set('null', null)
  const bytes = ['large', 'null'].reduce((n, key) => n + cache.keySpace.fromKey(key).length, 0)
  const view = await cache.keyView(Filters.present(), { maxBytes: bytes })
  try {
    assert.deepEqual((await Array.fromAsync(view)).sort(), ['large', 'null'])
    assert.equal(view.metrics.residentBytes, bytes)
  } finally {
    await view.close()
  }
}

async function siblings (cache, source) {
  await source.clear()
  const values = await cache.view(scores)
  const keys = await cache.keyView(scores)
  try {
    await source.set('sibling', 12)
    await until(() => keys.has('sibling') && values.get('sibling') === 12)
    await keys.close()
    await source.set('sibling', 3)
    await until(() => !values.has('sibling'))
    assert.equal(await cache.get('sibling'), 3)
  } finally {
    await Promise.all([keys.close(), values.close()])
  }
}

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    it('maintains only matching keys on ' + format + ' to ' + storage, async function () {
      this.timeout(30000)
      const reader = new Session({ format })
      const writer = new Session({ format, pofTypes: [accountType] })
      const name = storage + '-key-view-' + randomUUID()
      const cache = reader.getCache(name)
      const source = writer.getCache(name)
      const entries = cache.client.entrySet
      cache.client.entrySet = () => assert.fail('Unexpected entry query')
      try {
        await transitions(cache, source)
        await membership(cache, source, format)
        cache.client.entrySet = entries
        await siblings(cache, source)
        assert.equal(cache.mapEventsHandler.groups.size, 0)
      } finally {
        cache.client.entrySet = entries
        await Promise.all([reader.close(), writer.close()])
      }
    })
  }
}
