/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { credentials } = require('@grpc/grpc-js')
const { it } = require('mocha')
const { Session, Filters: F, Processors: P, PriorityProcessor } = require('../../lib')
const { NamedCacheServiceClient } = require('../../lib/grpc/services_grpc_pb')
const { GetRequest } = require('../../lib/grpc/messages_pb')
const json = value => Buffer.from('\x15' + JSON.stringify(value))

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`keeps empty processor maps empty on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(45000)
    const session = new Session({ cacheProtocol, format })
    const name = storage + '-empty-processor-map-' + randomUUID()
    const cache = session.getCache(name)
    const observer = new NamedCacheServiceClient(process.env.COHERENCE_SERVER_ADDRESS, credentials.createInsecure())
    const values = new Map([['one', 7], ['other', 31], ['zero', 0], ['false', false], ['empty', ''], ['null', null]])
    let calls = 0, reads = 0, near
    async function stored (key, value, present = true) {
      const request = new GetRequest().setCache(name).setScope(session.scope).setFormat('json').setKey(json(key))
      const response = await new Promise((resolve, reject) => observer.get(request,
        { deadline: Date.now() + 10000 }, (error, result) => error ? reject(error) : resolve(result)))
      assert.equal(response.getPresent(), present)
      assert.deepEqual(Buffer.from(response.getValue_asU8()), present ? json(value) : Buffer.alloc(0))
      reads++
    }
    async function unchanged () {
      for (const [key, value] of values) await stored(key, value)
      await stored('absent', undefined, false)
    }
    const invoke = async (key, p) => { calls++; return cache.invoke(key, p) }
    const invokeAll = async (selector, p) => { calls++; return new Map(await cache.invokeAll(selector, p)) }
    try {
      for (const [key, value] of values) await cache.set(key, value)
      await unchanged()
      near = await cache.near()
      assert.equal(await near.get('one'), 7)
      const processors = [P.conditionalPutAll(F.always(), new Map()), P.conditionalPutAll(F.never(), new Map())]
      for (const insert of [false, true]) for (const current of [false, true]) processors.push(P.versionedPutAll(new Map(), insert, current))
      for (const p of processors) {
        for (const key of ['one', 'null', 'absent']) assert.equal(await invoke(key, p), null)
        assert.deepEqual(await invokeAll([...values.keys(), 'absent'], p), new Map())
        assert.deepEqual(await invokeAll(F.always(), p), new Map())
        assert.equal(await invoke('one', p.when(F.always())), null)
        assert.equal(await invoke('one', new PriorityProcessor(p)), null)
        assert.deepEqual(await invoke('one', p.andThen(P.extract())), [null, 7])
        await unchanged()
        assert.equal(await near.get('one'), 7)
      }
      for (const p of [processors[0], processors.at(-1)]) {
        const chain = p.andThen(P.conditionalPut(F.always(), 99, false)).andThen(P.extract())
        assert.deepEqual(await invokeAll([], chain), new Map())
        await stored('one', 7)
        assert.deepEqual(await invoke('one', chain), [null, null, 99])
        await stored('one', 99)
        await stored('other', 31)
        assert.equal(await near.get('one'), 99)
        await cache.set('one', 7)
      }
      await unchanged()
      await cache.set('reuse', 43)
      assert.equal(await cache.get('reuse'), 43)
      await stored('reuse', 43)
      assert.equal(calls, 52)
      assert.equal(reads, 63)
      console.log('EMPTY_PROCESSOR_MAP', cacheProtocol, format, storage, calls, reads)
    } finally {
      if (near) await near.close()
      observer.close()
      await session.close()
    }
  })
}
