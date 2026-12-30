/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { it } = require('mocha')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const { event } = require('../../lib')
const { run } = require('../view/scenarios')

async function until (test) {
  const end = Date.now() + 5000
  while (!test() && Date.now() < end) await delay(5)
  assert.ok(test())
}

async function present ({ cache, source }) {
  const routes = cache.mapEventsHandler.routes
  const main = await cache.near({ mode: 'present', maxEntries: 2 })
  const peer = await cache.near({ mode: 'auto' })
  const raw = cache.serializer.format === 'pof' ? await cache.encoded().near({ mode: 'present' }) : undefined
  try {
    assert.equal(routes.size, 0)
    await source.setAll(new Map([['a', 1], ['b', 2]]))
    const rows = await main.getAll(['a', 'b', 'missing'])
    assert.equal(rows.size, 2)
    assert.equal(await peer.get('a'), 1)
    if (raw) assert.deepEqual((await raw.get('a')).toBuffer(), cache.serializer.serialize(1))
    await until(() => routes.size === 2)
    assert.ok([...routes.keys()].every(id => id.startsWith('key:')))
    await source.set('outside', 0)
    await source.set('a', 3)
    await until(() => main.stats.residentEntries === 1 && !peer.stats.residentEntries && !raw?.stats.residentEntries)
    await until(() => routes.size === 1)
    assert.equal(await main.get('b'), 2)
    assert.equal(main.stats.hits, 1)
    assert.equal(await main.get('a'), 3)
    assert.equal(await peer.get('a'), 3)
    await peer.close()
    const reset = once(cache.internalEmitter, event.ListenerLifecycleEvent.RESET)
    const stream = await cache.mapEventsHandler.ensureStream()
    stream.cancel()
    await reset
    assert.equal(main.stats.residentEntries, 0)
    await source.set('a', 4)
    assert.equal(await main.get('a'), 4)
    await source.set('a', 5)
    await until(() => !main.stats.residentEntries)
    assert.equal(await main.get('a'), 5)
    await source.truncate()
    await until(() => !main.stats.residentEntries)
  } finally {
    await Promise.all([main.close(), peer.close(), raw?.close()])
  }
}

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    it('watches present keys on ' + format + ' to ' + storage, async function () {
      this.timeout(20000)
      await run(format, storage, present)
    })
  }
}

async function bundled ({ cache, source }) {
  const calls = []
  const getAll = cache.client.getAll
  cache.client.getAll = function (request, ...args) {
    calls.push(request.getKeyList().length)
    return getAll.call(this, request, ...args)
  }
  const reader = cache.readBundler({ maxSize: 4, delayMillis: 25 })
  try {
    await source.setAll(new Map([['a', 1], ['b', 2]]))
    const keys = ['a', 'b', 'missing', 'a']
    assert.deepEqual(await Promise.all(keys.map(key => reader.get(key))), [1, 2, undefined, 1])
    await source.set('a', 3)
    assert.equal(await reader.get('a'), 3)
    assert.deepEqual(calls, [3, 1])
    if (cache.getSerializer().format === 'pof') {
      await source.setAll(new Map([[1, 'int'], [1n, 'long']]))
      assert.deepEqual(await Promise.all([reader.get(1n), reader.get(1)]), ['long', 'int'])
    }
  } finally {
    reader.close()
  }
  assert.equal(await cache.get('a'), 3)
}

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    it('bundles independent reads on ' + format + ' to ' + storage, async function () {
      this.timeout(20000)
      await run(format, storage, bundled)
    })
  }
}
