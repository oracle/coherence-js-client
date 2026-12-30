/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { it } = require('mocha')
const { Session, pof, event } = require('../../lib')
const { PofSerializer } = require('../../lib/pof')
const { Account, accountType } = require('./account')
const { CompositeKey, keyType } = require('./portable')
const { scores } = require('../view/scenarios')

const compareHex = (a, b) => a.localeCompare(b)

function keysFor (storage) {
  const keys = [
    true, '1', new pof.Int16(1), 1, 1n, new pof.BigInteger(1n),
    new pof.Octet(1), new pof.Octet(255), new pof.Float32(1), new pof.Float64(1),
    0, new pof.Float32(0), new pof.Float32(-0), new pof.Float64(0), new pof.Float64(-0),
    new pof.Float32(Number.NaN), Number.NaN,
    Buffer.of(0, 255), Uint8Array.of(0, 255), new Account('Ada', 9007199254740993n, 'EUR')
  ]
  if (storage === 'pof') keys.push(new CompositeKey('west', 9007199254740993n))
  return keys
}

async function until (ready, label) {
  const end = performance.now() + 5000
  while (!ready() && performance.now() < end) await delay(5)
  assert.ok(ready(), label)
}

async function lifecycle (cache, source, keys) {
  const wire = new PofSerializer()
  const hex = key => cache.serializer.serialize(key).toString('hex')
  const batch = keys.map(hex).sort(compareHex)
  const seed = new Map(keys.map(k => [k, 11]))
  while (seed.size < 32) seed.set('other-' + seed.size, 99)
  await source.setAll(seed)

  // Capture the actual request filter and every returned row before local narrowing.
  const calls = []
  const rpc = cache.client.entrySet
  cache.client.entrySet = function (request, ...args) {
    const filter = wire.deserialize(request.getFilter_asU8())
    const requested = filter.typeId === 72
      ? filter.fields[1][1].value.map(node => wire.serialize(node).toString('hex')).sort(compareHex)
      : undefined
    calls.push({ requested, rows: [] })
    return rpc.call(this, request, ...args)
  }

  // Hold the end of the initial scan and the first repair while the writer
  // changes every typed key. Each pass must use a single mixed restriction.
  const updated = new Set()
  const add = cache.addMapListener.bind(cache)
  cache.addMapListener = (listener, selector, lite, signal) => {
    if (lite) listener.on(event.MapEventType.UPDATE, e => updated.add(e.keyIdentity(cache.keySpace)))
    return add(listener, selector, lite, signal)
  }
  const scan = cache.streamViewEntries.bind(cache)
  let pass = 0
  cache.streamViewEntries = async function * (predicate, signal) {
    for await (const row of scan(predicate, signal)) {
      calls.at(-1).rows.push(cache.keySpace.bytes(row.identity).toString('hex'))
      yield row
    }
    if (++pass <= 2) {
      updated.clear()
      await source.setAll(new Map(keys.map(k => [k, 11 + pass])))
      await until(() => updated.size === keys.length, 'all peer updates')
    }
  }
  const view = await cache.view(scores)
  const check = async (key, expected) => {
    await until(() => !view.metrics.pendingKeys && view.get(key) === expected, hex(key))
    assert.deepEqual(calls.splice(0), [{ requested: [hex(key)], rows: expected === undefined ? [] : [hex(key)] }])
  }
  try {
    assert.equal(view.size, 32)
    const first = calls.shift()
    assert.equal(first.requested, undefined)
    assert.deepEqual(first.rows.sort(compareHex), [...seed.keys()].map(hex).sort(compareHex))
    assert.equal(calls.length, 2)
    for (const call of calls.splice(0)) {
      assert.deepEqual(call.requested, batch)
      assert.deepEqual(call.rows.sort(compareHex), batch)
    }
    for (const key of keys) {
      assert.equal(view.get(key), 13, hex(key))
      await source.set(key, 14)
      await check(key, 14)
      await source.set(key, 0)
      await check(key, undefined)
      await source.set(key, 15)
      await check(key, 15)
      await source.delete(key)
      await check(key, undefined)
    }
    assert.equal(view.size, 32 - keys.length)
    assert.equal(view.metrics.resyncCount, 0)
  } finally {
    await view.close()
  }
}

for (const [storage, cacheProtocol] of [['pof', 'v0'], ['java', 'v0'], ['pof', 'v1'], ['java', 'v1']]) {
  const keys = keysFor(storage)
  // The initial bulk seed includes Binary and byte[] keys (oracle/coherence#255).
  const knownFailure = cacheProtocol === 'v1' && storage === 'java' && process.env.CE_BINARY_PUT_ALL === 'false'
  const check = knownFailure ? it.skip : it
  check(cacheProtocol + ' restricts repairs for ' + keys.length + ' typed POF keys on ' + storage + ' storage', async function () {
    this.timeout(45000)
    const options = { format: 'pof', pofTypes: [keyType, accountType] }
    const reader = new Session({ ...options, cacheProtocol })
    const writer = new Session({ ...options, cacheProtocol })
    const name = storage + '-view-keys-' + randomUUID()
    try {
      await lifecycle(reader.getCache(name), writer.getCache(name), keys)
    } finally {
      await Promise.all([reader.close(), writer.close()])
    }
  })
}
