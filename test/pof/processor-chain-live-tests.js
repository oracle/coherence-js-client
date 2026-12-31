/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { credentials } = require('@grpc/grpc-js')
const { it } = require('mocha')
const { Session, Filters: F, Processors: P } = require('../../lib')
const { NamedCacheServiceClient } = require('../../lib/grpc/services_grpc_pb')
const { GetRequest } = require('../../lib/grpc/messages_pb')
const json = value => Buffer.from('\x15' + JSON.stringify(value))

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`preserves reused processor chains on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(20000)
    const session = new Session({ cacheProtocol, format })
    const name = storage + '-processor-chain-' + randomUUID()
    const cache = session.getCache(name)
    const observer = new NamedCacheServiceClient(process.env.COHERENCE_SERVER_ADDRESS, credentials.createInsecure())
    let reads = 0, calls = 0
    async function stored (key, value) {
      const request = new GetRequest().setCache(name).setScope(session.scope).setFormat('json').setKey(json(key))
      const response = await new Promise((resolve, reject) => observer.get(request,
        { deadline: Date.now() + 10000 }, (error, result) => error ? reject(error) : resolve(result)))
      assert.equal(response.getPresent(), true)
      assert.deepEqual(Buffer.from(response.getValue_asU8()), json(value))
      reads++
    }
    const invoke = async p => { calls++; return cache.invoke('one', p) }
    try {
      await cache.set('one', 7)
      await cache.set('other', 31)
      await stored('one', 7)
      await stored('other', 31)
      const base = P.nop().andThen(P.nop())
      const wrapped = base.when(F.always())
      const write = base.andThen(P.conditionalPut(F.always(), 99, false))
      const read = base.andThen(P.extract())
      const nested = base.andThen(base)
      for (const [p, expected] of [[base, [true, true]], [wrapped, [true, true]],
        [read, [true, true, 7]], [nested, [true, true, [true, true]]]]) {
        assert.deepEqual(await invoke(p), expected)
        await stored('one', 7)
      }
      calls++
      assert.deepEqual(new Map(await cache.invokeAll(['one', 'other'], base)),
        new Map([['one', [true, true]], ['other', [true, true]]]))
      await stored('one', 7)
      await stored('other', 31)
      assert.deepEqual(await invoke(write), [true, true, null])
      await stored('one', 99)
      await stored('other', 31)
      assert.deepEqual(await invoke(base), [true, true])
      assert.deepEqual(await invoke(read), [true, true, 99])
      await stored('one', 99)
      await stored('other', 31)
      await cache.set('reuse', 43)
      assert.equal(await cache.get('reuse'), 43)
      await stored('reuse', 43)
      assert.equal(calls, 8)
      assert.equal(reads, 13)
      console.log('PROCESSOR_CHAIN_REUSE', cacheProtocol, format, storage, calls, reads)
    } finally {
      observer.close()
      await session.close()
    }
  })
}
