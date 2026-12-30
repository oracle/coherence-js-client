/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { it } = require('mocha')
const { Session, Filters } = require('../../lib')
const { CompositeKey, keyType, boxedKeyType } = require('./portable')

// POF storage preserves both encodings. Conversion to a Java key can normalize them.
it('rejects mismatched POF keys in filtered, paged and streamed reads and keeps the session usable', async function () {
  this.timeout(20000)
  const writer = new Session({ format: 'pof', pofTypes: [boxedKeyType] })
  const reader = new Session({ format: 'pof', pofTypes: [keyType] })
  try {
    const name = 'pof-js-identity-' + randomUUID()
    const boxed = writer.getCache(name)
    const primitive = reader.getCache(name)
    const one = new CompositeKey('west', 1n)
    await boxed.set(one, 'one')
    assert.deepEqual(await Array.fromAsync(boxed.streamKeys()), [one])
    const reads = [
      () => Array.fromAsync(primitive.streamKeys()),
      () => Array.fromAsync(primitive.streamEntries()),
      async () => Array.fromAsync(await primitive.keys()),
      async () => Array.fromAsync(await primitive.entries()),
      () => primitive.keys(Filters.always()),
      () => primitive.entries(Filters.always())
    ]
    for (const read of reads) await assert.rejects(read(), /round-trip/)
    assert.equal(await boxed.delete(one), 'one')

    const shared = new CompositeKey('west', 42n)
    await boxed.set(shared, 'answer')
    assert.deepEqual(await Array.fromAsync(primitive.streamKeys()), [shared])
    assert.equal(await primitive.delete(shared), 'answer')
  } finally {
    await Promise.all([reader.close(), writer.close()])
  }
})

const { JsonIntegerKey, event, Processors, Extractors } = require('../../lib')
const { run } = require('../view/scenarios')
const { duringGap } = require('../view/recovery')
const { setTimeout: delay } = require('node:timers/promises')

async function adjacent ({ cache, source }) {
  const low = new JsonIntegerKey(9007199254740992n)
  const high = new JsonIntegerKey(low.value + 1n)
  await source.set(high, 42)
  const view = await cache.view(Filters.always())
  const near = await cache.near()
  const events = []
  const listen = tag => new event.MapListener().on(event.MapEventType.UPDATE, e => events.push([tag, e.key.value]))
  const left = listen('low')
  const right = listen('high')
  async function until (check) {
    const end = Date.now() + 5000
    while (!check() && Date.now() < end) await delay(5)
    assert.ok(check())
  }
  try {
    assert.equal(view.get(high), 42)
    assert.equal(view.has(low), false)
    await source.set(low, 7)
    await until(() => view.get(low) === 7)
    const ids = (await Array.fromAsync(cache.streamKeys())).map(key => key.value)
    assert.deepEqual(new Set(ids), new Set([low.value, high.value]))
    const bulk = await cache.getAll([low, high])
    assert.equal(bulk.get(low), 7)
    assert.equal(bulk.get(high), 42)
    await cache.addMapListener(left, low)
    await cache.addMapListener(right, high)
    assert.equal(await near.get(low), 7)
    assert.equal((await near.getAll([low, high])).get(high), 42)
    await source.set(high, 43)
    await until(() => events.length && view.get(high) === 43)
    assert.equal(near.stats.residentEntries, 1)
    assert.equal(await near.get(low), 7)
    assert.equal(await near.get(high), 43)
    await duringGap(cache, view, () => source.set(high, 44))
    assert.equal(view.get(high), 44)
    await source.set(high, 45)
    await until(() => events.length >= 2 && view.get(high) === 45)
    assert.equal(view.get(low), 7)
    assert.deepEqual(events, [['high', high.value], ['high', high.value]])
  } finally {
    await cache.removeMapListener(left, low)
    await cache.removeMapListener(right, new JsonIntegerKey(high.value))
    await near.close()
    await view.close()
  }
}
for (const storage of ['pof', 'java']) {
  it('preserves adjacent JSON integer keys on ' + storage, async function () {
    this.timeout(20000)
    await run('json', storage, adjacent)
  })
}

async function bulkKeys ({ cache, source }) {
  const large = () => new JsonIntegerKey(9007199254740993n)
  const east = () => ({ id: 1, tenant: 'east' })
  const keys = () => [east(), { id: 1 }, { id: 1, tenant: 'west' }, { id: large() },
    { id: '🥁', nested: ['x', 1] }, true, 1, '1', 1n, large(), false, 0, '']
  const entries = new Map(keys().map((key, i) => [key, i + 1]))
  await source.setAll(entries)
  const near = await cache.near()
  try {
    const input = keys()
    const check = rows => {
      assert.equal(rows.size, entries.size)
      for (const [i, key] of input.entries()) assert.equal(rows.get(key), i + 1)
      for (const [key, value] of entries) assert.equal(rows.get(key), value)
      assert.equal(rows.has({ tenant: 'east', id: 1 }), false)
    }
    const read = [...input, 'absent', east(), large()]
    check(await cache.getAll(read.values()))
    check(await near.getAll(read))
    check(await near.getAll(input))
    const extract = Processors.extract(Extractors.identity())
    check(await cache.invokeAll(input, extract))
    check(await cache.invokeAll(Filters.always(), extract))
    const selected = await cache.keys(Filters.always())
    assert.equal(await selected.has(east()), true)

    await assert.rejects(cache.setAll(new Map([[east(), 900], [east(), 901]])), /Duplicate JSON/)
    await assert.rejects(cache.setAll(new Map([[east(), 900], [{ id: 1, tenant: undefined }, 901]])), /JSON key/)
    await assert.rejects(cache.invokeAll([large(), large()], extract), /Duplicate JSON/)
    check(await source.getAll(input))
    await cache.setAll(new Map([[east(), 101]]))
    assert.equal((await source.getAll([east()])).get(east()), 101)
    assert.equal(await source.get({ id: 1 }), 2)
  } finally {
    await near.close()
  }
}

for (const storage of ['pof', 'java']) {
  it('preserves JSON bulk key identity on ' + storage, async function () {
    this.timeout(20000)
    await run('json', storage, bulkKeys)
  })
}
