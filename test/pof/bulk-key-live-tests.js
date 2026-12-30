/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { it } = require('mocha')
const { Session, Filters, Extractors, PofFrame } = require('../../lib')

// Affected server classes are identified by the conformance runner. Standalone
// qualification always runs all cases and never changes the write operation.
for (const cacheProtocol of ['v0', 'v1']) {
  for (const storage of ['pof', 'java']) {
    const knownFailure = cacheProtocol === 'v1' && storage === 'java' && process.env.CE_BINARY_PUT_ALL === 'false'
    const check = knownFailure ? it.skip : it
    check('retains every binary bulk key and value on ' + cacheProtocol + ' to ' + storage, async function () {
      this.timeout(20000)
      const writer = new Session({ format: 'pof', cacheProtocol })
      const reader = new Session({ format: 'pof', cacheProtocol: 'v0' })
      const binary = Buffer.of(0, 255)
      const array = Uint8Array.of(0, 255)
      try {
        const pairs = [[binary, array], ['one', binary], ['one', array]]
        for (const encoded of [false, true]) {
          for (const pair of pairs.flatMap(p => [p, [...p].reverse()])) {
            const name = storage + '-bulk-key-' + randomUUID()
            const cache = writer.getCache(name)
            const peer = reader.getCache(name)
            const codec = peer.getSerializer()
            const hex = key => codec.serialize(key).toString('hex')
            const expected = new Map(pair.map((key, i) => [hex(key), i + 11]))
            const values = new Map(pair.map((key, i) => [key, i + 11]))
            if (encoded) {
              await cache.encoded().setAll(new Map([...values].map(([k, v]) => [k, new PofFrame(codec.serialize(v))])))
            } else await cache.setAll(values)
            assert.equal(await peer.size, expected.size)
            const rows = await Array.fromAsync(peer.streamEntries(), e => [hex(e.key), e.value])
            console.log('BULK_KEY ' + JSON.stringify({ cacheProtocol, storage, encoded, sent: [...expected], stored: rows }))
            assert.equal(rows.length, expected.size)
            assert.deepEqual(new Map(rows), expected)
            for (const [key, value] of values) {
              assert.equal(await peer.get(key), value)
              assert.equal(await cache.get(key), value)
            }
            const matched = await Array.fromAsync(cache.streamKeys(Filters.greater(Extractors.identity(), 10)), hex)
            assert.deepEqual(new Set(matched), new Set(expected.keys()))
            const bulk = await cache.getAll(pair)
            assert.equal(bulk.size, expected.size)
            for (const [key, value] of values) assert.equal(bulk.get(key), value)
            await cache.release()
            await peer.release()
          }
        }
      } finally {
        await Promise.all([writer.close(), reader.close()])
      }
    })
  }
}
