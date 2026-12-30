/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { it } = require('mocha')
const { Session, Aggregators: A, Extractors: E, JsonIntegerKey } = require('../../lib')
const { CompositeKey, keyType, boxedKeyType } = require('./portable')
const self = E.identity()

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['pof', 'java']) {
  it(`preserves reducer keys on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(20000)
    const session = new Session({ cacheProtocol, format })
    const cache = session.getCache(storage + '-reducer-keys-' + randomUUID())
    const codec = cache.getSerializer()
    const encode = key => (codec.serializeKey ? codec.serializeKey(key) : codec.serialize(key)).toString('hex')
    const keys = format === 'json'
      ? [{ id: 1 }, { id: 1, tenant: 'east' }, '1', 1n, true, 1,
          new JsonIntegerKey(9007199254740992n), new JsonIntegerKey(9007199254740993n)]
      : ['1', 1n, true, 1, 9007199254740993n, Buffer.of(0, 255)]
    const entries = keys.map((key, i) => [key, 7 + i])
    const expected = new Map(entries.map(([key, value]) => [encode(key), value]))
    const pairs = result => result instanceof Map ? [...result] : result.map(e => [e.key, e.value])
    const check = (result, wanted = expected) => {
      const rows = pairs(result).map(([key, value]) => [encode(key), value])
      assert.equal(rows.length, wanted.size)
      assert.deepEqual(new Map(rows), wanted)
    }
    try {
      for (const [key, value] of entries) await cache.set(key, value)
      for (const agent of [A.reduce(self), A.priority(A.reduce(self))]) check(await cache.aggregate(agent))
      check(await cache.aggregate(keys.slice(0, 1), A.reduce(self)), new Map([[encode(keys[0]), 7]]))
      const combined = await cache.aggregate(A.count().andThen(A.reduce(self)))
      assert.equal(combined[0], expected.size)
      check(format === 'json' ? combined[1].entries : combined[1])
      const grouped = pairs(await cache.aggregate(A.groupBy(self, A.priority(A.reduce(self)))))
      assert.equal(grouped.length, entries.length)
      for (const [label, result] of grouped) {
        const key = entries.find(([, value]) => value === label)[0]
        check(format === 'json' ? result.entries : result, new Map([[encode(key), label]]))
      }
      for (const [key, value] of entries) assert.equal(await cache.get(key), value)
      assert.equal(await cache.aggregate(A.count()), expected.size)
      if (format === 'pof') check(await cache.aggregate([], A.reduce(self)), new Map())
      await cache.clear()
      // Stock JSON cannot serialize ReducerAggregator's empty NullMap. Keep
      // empty result validation in the scripted tests and the POF live path.
      if (format === 'pof') check(await cache.aggregate(A.reduce(self)), new Map())
      if (format === 'json') {
        // Java materializes reducer keys as JsonObject. Map equality ignores
        // field order, so test this order independently of its equal object.
        const reordered = { tenant: 'east', id: 1 }
        await cache.set(reordered, 55)
        check(await cache.aggregate(A.reduce(self)), new Map([[encode(reordered), 55]]))
        assert.equal(await cache.get(reordered), 55)
      }
      console.log('REDUCER_KEY_LIVE', cacheProtocol, format, storage)
    } finally { await session.close() }
  })
}

for (const cacheProtocol of ['v0', 'v1']) {
  it('rejects normalized POF reducer record keys on ' + cacheProtocol, async function () {
    this.timeout(15000)
    const writer = new Session({ cacheProtocol, format: 'pof', pofTypes: [boxedKeyType] })
    const reader = new Session({ cacheProtocol, format: 'pof', pofTypes: [keyType] })
    const name = 'pof-reducer-record-' + randomUUID()
    const boxed = writer.getCache(name)
    const primitive = reader.getCache(name)
    try {
      const one = new CompositeKey('west', 1n)
      await boxed.set(one, 42)
      await assert.rejects(Array.fromAsync(primitive.streamKeys()), /round-trip/)
      // Java materializes this shared PortableObject key before serializing the
      // reducer map. Its writeLong(1) is compact, unlike the original boxed key.
      for (const agent of [A.reduce(self), A.priority(A.reduce(self))]) {
        await assert.rejects(boxed.aggregate(agent), /round-trip/)
      }
      assert.equal(await boxed.get(one), 42)
      assert.equal(await primitive.get(one), null)
      await boxed.delete(one)
      const compatible = new CompositeKey('west', 42n)
      await boxed.set(compatible, 43)
      assert.deepEqual(await boxed.aggregate(A.reduce(self)), new Map([[compatible, 43]]))
      assert.deepEqual(await primitive.aggregate(A.reduce(self)), new Map([[compatible, 43]]))
      console.log('REDUCER_RECORD_LIVE', cacheProtocol)
    } finally { await writer.close(); await reader.close() }
  })
}
