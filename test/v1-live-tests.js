/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { it } = require('mocha')
const { Session, Filters, Aggregators, ContinuousAggregationUnsupportedError } = require('../lib')
const { serviceFor } = require('../lib/v1/transport')
const { pack, unpack } = require('../lib/v1/protocol')

// Runs against the same CE image during both the plaintext and TLS cycles.
it('reads v0 writes over a v1 CacheService stream on the session channel', async function () {
  this.timeout(15000)
  const session = new Session()
  try {
    const name = 'java-protocols-' + randomUUID()
    const cache = session.getCache(name)
    const codec = cache.getSerializer()
    await cache.set('k', 'before')
    const v1 = serviceFor(session, 'CacheService')
    const { target } = await v1.request('EnsureCache', undefined,
      pack('coherence.cache.v1.EnsureCacheRequest', { cache: name }))
    assert.ok(target)
    // Exercise the isolated version negotiation on both plaintext and TLS.
    // The original protocol-1 cache ID must still work afterwards.
    const count = cache.continuousAggregation(Filters.always(), Aggregators.count())
    const supported = await count.register().then(() => true, error => {
      if (error instanceof ContinuousAggregationUnsupportedError) return false
      throw error
    })
    if (supported) {
      assert.equal(await count.query(), 1)
      await count.remove()
    }
    const reply = await v1.request('Get', target, pack('google.protobuf.BytesValue', { value: codec.serialize('k') }))
    const result = unpack('coherence.common.v1.OptionalValue', reply.message)
    assert.equal(result.present, true)
    assert.equal(codec.deserialize(result.value), 'before')
    v1.close()
    assert.equal(await cache.get('k'), 'before')
    await cache.destroy()
  } finally {
    await session.close()
  }
})

it('shares the session channel with a public JSON queue and deque', async function () {
  this.timeout(15000)
  const session = new Session({ cacheProtocol: 'v1' })
  try {
    const cache = session.getCache('java-v1-' + randomUUID())
    await cache.set('k', 41)
    const queue = await session.getQueue(randomUUID())
    const deque = await session.getDeque(randomUUID())
    assert.equal((await queue.offerTail('ready')).succeeded, true)
    assert.equal((await deque.offerTail('last')).succeeded, true)
    assert.equal((await deque.offerHead('first')).succeeded, true)
    assert.equal(await deque.peekTail(), 'last')
    assert.equal(await deque.pollTail(), 'last')
    assert.equal(await deque.pollHead(), 'first')
    assert.equal(await deque.pollTail(), null)
    await deque.destroy()
    assert.equal(await queue.peekHead(), 'ready')
    assert.equal(await queue.pollHead(), 'ready')
    assert.equal(await queue.pollHead(), null)
    await queue.destroy()
    assert.equal(queue.destroyed, true)
    assert.equal(await cache.get('k'), 41)
    assert.deepEqual(await Array.fromAsync(cache.streamKeys()), ['k'])
    await cache.destroy()
  } finally {
    await session.close()
  }
})

it('preserves POF Integer and Long on the session channel', async function () {
  this.timeout(15000)
  const session = new Session({ format: 'pof' })
  try {
    const deque = await session.getDeque(randomUUID())
    assert.ok((await deque.offerTail(1n)).succeeded)
    assert.ok((await deque.offerHead(1)).succeeded)
    assert.equal(await deque.pollTail(), 1n)
    assert.equal(await deque.pollHead(), 1)
    await deque.destroy()
  } finally {
    await session.close()
  }
})
