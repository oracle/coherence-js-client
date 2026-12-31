/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { credentials } = require('@grpc/grpc-js')
const { it } = require('mocha')
const { Session, Filters, Processors } = require('../../lib')
const { NamedCacheServiceClient } = require('../../lib/grpc/services_grpc_pb')
const { GetRequest } = require('../../lib/grpc/messages_pb')

const json = value => Buffer.from('\x15' + JSON.stringify(value))

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['pof', 'java']) {
  it(`retains ConditionalPut zero values on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(20000)
    const session = new Session({ cacheProtocol, format })
    const name = storage + '-conditional-zero-' + randomUUID()
    const cache = session.getCache(name)
    // A separate generated v0 client verifies the presence bit and literal JSON
    // bytes. A successful, null processor result alone cannot prove the write.
    const observer = new NamedCacheServiceClient(process.env.COHERENCE_SERVER_ADDRESS, credentials.createInsecure())
    let writes = 0, reads = 0
    async function stored (key, value, present = true) {
      const request = new GetRequest().setCache(name).setScope(session.scope).setFormat('json').setKey(json(key))
      const response = await new Promise((resolve, reject) => observer.get(request,
        { deadline: Date.now() + 10000 }, (error, result) => error ? reject(error) : resolve(result)))
      assert.equal(response.getPresent(), present)
      const bytes = Buffer.from(response.getValue_asU8())
      assert.deepEqual(bytes, present ? json(value) : Buffer.alloc(0))
      reads++
    }
    try {
      for (const value of [0, false, '', null, 7]) for (const returns of [false, true]) {
        const key = `${typeof value}-${JSON.stringify(value)}-${returns}`
        const missing = key + '-missing'
        const put = (filter, operand) => returns
          ? Processors.conditionalPut(filter, operand, false).returnCurrent()
          : Processors.conditionalPut(filter, operand, false)

        await cache.set(key, value) // Ordinary Put control, including mapped null.
        await stored(key, value)
        await cache.set(key, 42)
        assert.equal(await cache.invoke(key, put(Filters.always(), value)), null)
        writes++
        await stored(key, value)
        assert.equal(await cache.get(key), value)

        // Rejection must return the current zero value only when requested.
        assert.equal(await cache.invoke(key, put(Filters.never(), 99)), returns ? value : null)
        writes++
        await stored(key, value)

        assert.equal(await cache.invoke(missing, put(Filters.present(), value)), null)
        writes++
        await stored(missing, undefined, false)
        assert.equal(await cache.invoke(missing, put(Filters.always(), value)), null)
        writes++
        await stored(missing, value)
      }

      // Streamed processor envelopes must preserve the same three operands.
      for (const [i, value] of [0, false, ''].entries()) {
        const key = 'bulk-' + i
        await cache.set(key, 42)
        const result = await cache.invokeAll([key], Processors.conditionalPut(Filters.always(), value, false))
        // ConditionalPut does not publish rows for successful bulk updates.
        assert.equal(result.size, 0)
        writes++
        await stored(key, value)
      }
      await cache.set('reuse', 31)
      assert.equal(await cache.get('reuse'), 31)
      await stored('reuse', 31)
      assert.equal(await cache.size, 24)
      assert.equal(writes, 43)
      assert.equal(reads, 54)
      console.log('CONDITIONAL_PUT_ZERO', cacheProtocol, format, storage, writes, reads)
    } finally {
      observer.close()
      await session.close()
    }
  })
}
