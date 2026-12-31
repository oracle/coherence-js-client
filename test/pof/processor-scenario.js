/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { Session } = require('../../lib')
const { credentials } = require('@grpc/grpc-js')
const { NamedCacheServiceClient } = require('../../lib/grpc/services_grpc_pb')
const { GetRequest } = require('../../lib/grpc/messages_pb')
const frame = value => Buffer.from('\x15' + JSON.stringify(value))

/** Independent v0 presence and exact-frame checks for processor regressions. */
class RawJsonObserver {
  constructor (cache, scope) {
    this.cache = cache
    this.scope = scope
    this.reads = 0
    this.client = new NamedCacheServiceClient(process.env.COHERENCE_SERVER_ADDRESS, credentials.createInsecure())
  }

  async assertStored (key, value, present = true) {
    const request = new GetRequest().setCache(this.cache).setScope(this.scope).setFormat('json').setKey(frame(key))
    const result = await new Promise((resolve, reject) => this.client.get(request,
      { deadline: Date.now() + 10000 }, (error, response) => error ? reject(error) : resolve(response)))
    assert.equal(result.getPresent(), present)
    const expected = present ? frame(value) : Buffer.alloc(0)
    assert.deepEqual(Buffer.from(result.getValue_asU8()), expected)
    this.reads++
  }

  close () { this.client.close() }
}
/** Own one cache, near reader and raw observer for a processor validation case. */
async function withProcessorScenario (options, run) {
  const { prefix, cacheProtocol, format, storage, observeInitial = true, pofTypes } = options
  const session = new Session({ cacheProtocol, format, ...(pofTypes ? { pofTypes } : {}) })
  const name = storage + '-' + prefix + '-' + randomUUID()
  const cache = session.getCache(name)
  const observer = new RawJsonObserver(name, session.scope)
  let near
  try {
    await cache.set('one', 7)
    await cache.set('other', 31)
    if (observeInitial) {
      await observer.assertStored('one', 7)
      await observer.assertStored('other', 31)
    }
    near = await cache.near()
    assert.equal(await near.get('one'), 7)
    await run({ cache, near, observer, before: near.stats.invalidations })
  } finally {
    if (near) await near.close()
    observer.close()
    await session.close()
  }
}
module.exports = { withProcessorScenario }
