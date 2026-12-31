/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { it } = require('mocha')
const { event, Session } = require('../../lib')
const { INSERT, UPDATE, DELETE } = event.MapEventType

// Delay only the successful RPC callback. The writer, event stream and
// subsequent reads all use the real proxy while the local write is pending.
async function holdReply (cache, method, write, during) {
  const original = cache.client[method]
  const held = Promise.withResolvers()
  cache.client[method] = function (request, metadata, options, callback) {
    return original.call(this, request, metadata, options, (err, reply) => {
      if (err) callback(err)
      else held.resolve(() => callback(null, reply))
    })
  }
  try {
    const result = write()
    result.catch(held.reject)
    const release = await held.promise
    try {
      await during()
    } finally {
      release()
    }
    return await result
  } finally {
    cache.client[method] = original
  }
}

async function exercise (cache, peer, listener, readers) {
  const signal = AbortSignal.timeout(20000)
  const next = type => once(listener, type, { signal }).then(([change]) => change)
  const operations = [
    ['put', () => cache.set('k', 11), 7],
    ['putAll', () => cache.setAll(new Map([['k', 11], ['other', 42]])), undefined],
    ['replaceMapping', () => cache.replaceMapping('k', 7, 11), true]
  ]
  let present = false
  for (const [method, write, reply] of operations) {
    for (const newer of [31, null]) {
      const seed = next(present ? UPDATE : INSERT)
      await peer.set('k', 7)
      assert.equal((await seed).newValue, 7)
      for (const reader of readers) {
        assert.equal(await reader.get('k'), 7)
        assert.equal(reader.stats.residentEntries, 1)
      }
      const mine = next(UPDATE)
      const result = await holdReply(cache, method, write, async () => {
        assert.equal((await mine).newValue, 11)
        const later = next(newer === null ? DELETE : UPDATE)
        if (newer === null) await peer.delete('k')
        else await peer.set('k', newer)
        const change = await later
        assert.equal(change.oldValue, 11)
        assert.equal(change.newValue, newer)
        for (const reader of readers) {
          const before = reader.stats.bypasses
          assert.equal(await reader.get('k'), newer)
          assert.equal(reader.stats.bypasses, before + 1)
          assert.equal(reader.stats.residentEntries, 0)
        }
      })
      assert.equal(result, reply)
      present = newer !== null
      for (const reader of readers) {
        assert.equal(reader.stats.residentEntries, 0)
        assert.equal(await reader.getOrDefault('k', 'absent'), newer ?? 'absent')
        assert.equal(reader.stats.residentEntries, newer === null ? 0 : 1)
      }
    }
  }
}

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`keeps newer events ahead of late write replies on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(30000)
    const session = new Session({ cacheProtocol, format })
    const writer = new Session({ format })
    const name = storage + '-near-ack-' + randomUUID()
    const cache = session.getCache(name)
    const listener = new event.MapListener()
    const readers = []
    try {
      await cache.addMapListener(listener, 'k')
      for (const mode of ['invalidate', 'present', 'auto']) readers.push(await cache.near({ mode }))
      await exercise(cache, writer.getCache(name), listener, readers)
      await cache.removeMapListener(listener, 'k')
      console.log('NEAR_ACK', cacheProtocol, format, storage, readers.length)
    } finally {
      await Promise.all(readers.map(reader => reader.close()))
      await Promise.all([session.close(), writer.close()])
    }
  })
}
