/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { credentials } = require('@grpc/grpc-js')
const { it } = require('mocha')
const { Session, Filters: F, Processors: P, Extractors: E, processor } = require('../../lib')
const { NamedCacheServiceClient } = require('../../lib/grpc/services_grpc_pb')
const { GetRequest } = require('../../lib/grpc/messages_pb')
const json = value => Buffer.from('\x15' + JSON.stringify(value))

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`validates conditional guards on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(30000)
    const session = new Session({ cacheProtocol, format })
    const name = storage + '-json-guards-' + randomUUID()
    const cache = session.getCache(name)
    const observer = new NamedCacheServiceClient(process.env.COHERENCE_SERVER_ADDRESS, credentials.createInsecure())
    let reads = 0, rejected = 0, near
    async function stored (key, value) {
      const request = new GetRequest().setCache(name).setScope(session.scope).setFormat('json').setKey(json(key))
      const response = await new Promise((resolve, reject) => observer.get(request,
        { deadline: Date.now() + 10000 }, (error, result) => error ? reject(error) : resolve(result)))
      assert.equal(response.getPresent(), true)
      assert.deepEqual(Buffer.from(response.getValue_asU8()), json(value))
      reads++
    }
    try {
      await cache.set('one', 7)
      await cache.set('other', 31)
      await stored('one', 7)
      await stored('other', 31)
      near = await cache.near()
      assert.equal(await near.get('one'), 7)
      const before = near.stats.invalidations
      // Fail locally if a malformed control reaches readiness or RPC submission.
      const methods = ['waitForReady', 'invoke', 'invokeAll']
      const originals = methods.map(name => cache.client[name])
      try {
        for (const name of methods) cache.client[name] = assert.fail
        const invalid = [P.conditionalPut(undefined, 99), P.conditionalPut(null, 99),
          P.conditionalRemove(null), P.nop().when(null), new processor.CompositeProcessor(),
          new processor.ConditionalProcessor(F.always(), null),
          P.nop().andThen(P.conditionalPut(null, 99)), P.conditionalPut(F.all(F.always(), null), 99)]
        for (const p of invalid) for (const send of [() => cache.invoke('one', p),
          () => cache.invokeAll(['one'], p), () => cache.invokeAll(F.always(), p), () => cache.invokeAll([], p)]) {
          await assert.rejects(send(), /JSON|POF/)
          rejected++
        }
        assert.equal(await near.get('one'), 7)
        assert.equal(near.stats.invalidations, before)
      } finally {
        for (const [i, name] of methods.entries()) cache.client[name] = originals[i]
      }
      await stored('one', 7)
      await stored('other', 31)
      for (const value of [0, false, '', null]) {
        assert.equal(await cache.invoke('one', P.conditionalPut(F.always(), value, false)), null)
        assert.equal(await cache.invoke('one', P.conditionalRemove(F.never(), true)), value)
        await stored('one', value)
      }
      assert.equal((await cache.invokeAll(['one', 'other'], P.conditionalPut(F.any(), 99, false))).size, 0)
      await stored('one', null)
      await stored('other', 31)
      assert.equal((await cache.invokeAll(['one', 'other'], P.conditionalPut(F.all(), 0, false))).size, 0)
      await stored('one', 0)
      await stored('other', 0)
      await cache.addIndex(E.identity(), false, null)
      await cache.removeIndex(E.identity())
      await cache.set('reuse', 43)
      assert.equal(await cache.get('reuse'), 43)
      await stored('reuse', 43)
      assert.equal(rejected, 32)
      assert.equal(reads, 13)
      console.log('JSON_GUARD_VALIDATION', cacheProtocol, format, storage, rejected, reads)
    } finally {
      if (near) await near.close()
      observer.close()
      await session.close()
    }
  })
}
