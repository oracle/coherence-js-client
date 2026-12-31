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
const { Item, itemType } = require('./item')
const json = value => Buffer.from('\x15' + JSON.stringify(value))

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`validates versioned proposals on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(30000)
    const session = new Session({ cacheProtocol, format, ...(format === 'pof' ? { pofTypes: [itemType] } : {}) })
    const name = storage + '-versioned-values-' + randomUUID()
    const cache = session.getCache(name)
    const observer = new NamedCacheServiceClient(process.env.COHERENCE_SERVER_ADDRESS, credentials.createInsecure())
    let reads = 0, rejected = 0, positive = 0, near
    async function stored (key, value, present = true) {
      const request = new GetRequest().setCache(name).setScope(session.scope).setFormat('json').setKey(json(key))
      const response = await new Promise((resolve, reject) => observer.get(request,
        { deadline: Date.now() + 10000 }, (error, result) => error ? reject(error) : resolve(result)))
      assert.equal(response.getPresent(), present)
      assert.deepEqual(Buffer.from(response.getValue_asU8()), present ? json(value) : Buffer.alloc(0))
      reads++
    }
    try {
      await cache.set('one', 7)
      await cache.set('other', 31)
      near = await cache.near()
      assert.equal(await near.get('one'), 7)
      const before = near.stats.invalidations
      const methods = ['waitForReady', 'invoke', 'invokeAll']
      const originals = methods.map(name => cache.client[name])
      try {
        for (const name of methods) cache.client[name] = assert.fail
        const good = format === 'json' ? { '@version': 1, score: 7 } : new Item(7, 1)
        for (const value of [null, undefined, { toJSON: () => null }, { toJSON: () => undefined }]) {
          for (const p of [P.versionedPut(value, true, true), P.versionedPutAll(new Map([['good', good], ['bad', value]]), true, true)]) {
            for (const wrapped of [p, p.when(F.never()), P.conditionalPut(F.always(), 42).andThen(p), new PriorityProcessor(p)]) {
              for (const send of [() => cache.invoke('one', wrapped), () => cache.invokeAll(['one'], wrapped),
                () => cache.invokeAll(F.always(), wrapped), () => cache.invokeAll([], wrapped)]) {
                await assert.rejects(send(), /JSON|POF/)
                rejected++
              }
            }
          }
        }
        assert.equal(await near.get('one'), 7)
        assert.equal(near.stats.invalidations, before)
      } finally {
        for (const [i, name] of methods.entries()) cache.client[name] = originals[i]
      }
      await stored('one', 7)
      await stored('other', 31)
      await stored('good', undefined, false)
      await stored('bad', undefined, false)
      assert.equal(await cache.invoke('one', P.conditionalPut(F.always(), null, false)), null)
      await stored('one', null)
      assert.deepEqual(await cache.invoke('other', P.versionedPutAll(new Map(), true, true).andThen(P.extract())), [null, 31])
      await stored('other', 31)
      if (format === 'json') {
        // Stock JsonObject implements Versionable; no application alias or binding is added.
        const first = { '@version': 1, score: 7 }, second = { '@version': 2, score: 11 }
        assert.equal(await cache.invoke('single', P.versionedPut(first, false, true)), null)
        await stored('single', undefined, false)
        assert.equal(await cache.invoke('single', P.versionedPut(first, true, true)), null)
        await stored('single', { '@version': 2, score: 7 })
        assert.deepEqual(await cache.invoke('single', P.versionedPut(first, true, true)), { '@version': 2, score: 7 })
        await stored('single', { '@version': 2, score: 7 })
        assert.equal(await cache.invoke('single', P.versionedPut(second, false, false)), null)
        await stored('single', { '@version': 3, score: 11 })
        assert.equal((await cache.invokeAll(['bulk'], P.versionedPutAll(new Map([['bulk', first]]), false, false))).size, 0)
        await stored('bulk', undefined, false)
        assert.equal((await cache.invokeAll(['bulk'], P.versionedPutAll(new Map([['bulk', first]]), true, false))).size, 0)
        await stored('bulk', { '@version': 2, score: 7 })
        assert.deepEqual(new Map(await cache.invokeAll(['bulk'], P.versionedPutAll(new Map([['bulk', first]]), false, true))),
          new Map([['bulk', { '@version': 2, score: 7 }]]))
        await stored('bulk', { '@version': 2, score: 7 })
        assert.equal((await cache.invokeAll(['bulk'], P.versionedPutAll(new Map([['bulk', second]]), false, true))).size, 0)
        await stored('bulk', { '@version': 3, score: 11 })
        positive = 8
      }
      await cache.set('reuse', 43)
      assert.equal(await cache.get('reuse'), 43)
      await stored('reuse', 43)
      assert.equal(rejected, 128)
      assert.equal(reads, 7 + positive)
      console.log('VERSIONED_VALUES', cacheProtocol, format, storage, rejected, reads, positive)
    } finally {
      if (near) await near.close()
      observer.close()
      await session.close()
    }
  })
}
