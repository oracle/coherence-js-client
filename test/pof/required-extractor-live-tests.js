/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { credentials } = require('@grpc/grpc-js')
const { it } = require('mocha')
const { Session, Filters: F, Processors: P, Extractors: E, extractor, PriorityProcessor,
  ConditionalExtractor, ExtractorComparator, SafeComparator, InverseComparator, ChainedComparator } = require('../../lib')
const { NamedCacheServiceClient } = require('../../lib/grpc/services_grpc_pb')
const { GetRequest } = require('../../lib/grpc/messages_pb')
const json = value => Buffer.from('\x15' + JSON.stringify(value))
const extract = value => Object.assign(P.extract(), { extractor: value })

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`validates required extractors on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(30000)
    const session = new Session({ cacheProtocol, format })
    const name = storage + '-required-extractors-' + randomUUID()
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
      const methods = ['waitForReady', 'invoke', 'invokeAll', 'addIndex', 'removeIndex']
      const originals = methods.map(name => cache.client[name])
      try {
        for (const name of methods) cache.client[name] = assert.fail
        const missing = [null, undefined, { toJSON: () => null }, { toJSON: () => undefined }]
        const bad = missing.flatMap(value => [value, new extractor.ChainedExtractor([E.identity(), value]),
          new extractor.MultiExtractor([E.identity(), value]), E.key(new extractor.ChainedExtractor([value]))])
        bad.push(new extractor.UniversalUpdater('n'), new extractor.CompositeUpdater('n'),
          new extractor.MultiExtractor([]), new extractor.ChainedExtractor([]),
          ...[null, undefined, ''].map(name => new extractor.UniversalExtractor(name)))
        for (const value of bad) {
          const p = extract(value)
          for (const wrapped of [p, p.when(F.never()), P.conditionalPut(F.always(), 42).andThen(p), new PriorityProcessor(p)]) {
            for (const send of [() => cache.invoke('one', wrapped), () => cache.invokeAll(['one'], wrapped),
              () => cache.invokeAll(F.always(), wrapped), () => cache.invokeAll([], wrapped)]) {
              await assert.rejects(send(), TypeError)
              rejected++
            }
          }
          for (const send of [() => cache.addIndex(value, false, null),
            () => cache.addIndex(value, true, new SafeComparator()), () => cache.removeIndex(value)]) {
            await assert.rejects(send(), TypeError)
            rejected++
          }
        }
        for (const value of missing) {
          const order = new ExtractorComparator(new extractor.ChainedExtractor([E.identity(), value]))
          for (const comparator of [order, new SafeComparator(order), new ChainedComparator([new InverseComparator(order)])]) {
            await assert.rejects(cache.addIndex(E.identity(), true, comparator), TypeError)
            rejected++
          }
        }
        assert.equal(await near.get('one'), 7)
        assert.equal(near.stats.invalidations, before)
      } finally { for (const [i, name] of methods.entries()) cache.client[name] = originals[i] }
      await stored('one', 7)
      await stored('other', 31)
      for (const value of [undefined, null, '']) assert.equal(await cache.invoke('one', P.extract(value)), 7)
      assert.equal(await cache.invoke('one', new PriorityProcessor(P.extract(E.identity()))), 7)
      assert.equal(await cache.invoke('one', P.extract(new extractor.ChainedExtractor([E.identity(), E.identity()]))), 7)
      assert.deepEqual(await cache.invoke('one', P.extract(new extractor.MultiExtractor([E.identity(), E.identity()]))), [7, 7])
      assert.equal(await cache.invoke('one', P.extract(E.key())), 'one')
      for (const value of [E.identity(), new extractor.ChainedExtractor([E.identity(), E.identity()]),
        new extractor.MultiExtractor([E.identity(), E.identity()]), new ConditionalExtractor(F.greater(E.identity(), 0), E.identity())]) {
        await cache.addIndex(value, false, null)
        await cache.removeIndex(value)
      }
      await cache.addIndex(E.identity(), true, new SafeComparator(new ExtractorComparator(E.identity())))
      await cache.removeIndex(E.identity())
      assert.equal(await cache.invoke('one', P.conditionalPut(F.always(), null)), null)
      assert.equal(await cache.invoke('one', P.extract()), null)
      await stored('one', null)
      await cache.set('reuse', 43)
      assert.equal(await cache.get('reuse'), 43)
      await stored('reuse', 43)
      assert.equal(rejected, 449)
      assert.equal(reads, 6)
      console.log('REQUIRED_EXTRACTORS', cacheProtocol, format, storage, rejected, reads)
    } finally {
      if (near) await near.close()
      observer.close()
      await session.close()
    }
  })
}
