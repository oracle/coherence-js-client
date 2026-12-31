/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { it } = require('mocha')
const { credentials } = require('@grpc/grpc-js')
const { Session, Processors: P, Filters: F, Extractors: E, extractor, util } = require('../../lib')
const { PofContext } = require('../../lib/pof-context')
const { NamedCacheServiceClient } = require('../../lib/grpc/services_grpc_pb')
const { GetRequest } = require('../../lib/grpc/messages_pb')

const document = (literal = true) => ({ n: 4, child: { n: 2, inner: { n: 3 } },
  ...(literal ? { 'child.n': 8 } : {}), 'child.inner.n': 16 })
const asMap = value => value && typeof value === 'object'
  ? new Map(Object.entries(value).map(([k, v]) => [k, asMap(v)])) : value
const plain = value => value instanceof Map ? Object.fromEntries([...value].map(([k, v]) => [k, plain(v)])) : value
const literal = () => new extractor.CompositeUpdater(new extractor.UniversalExtractor('child.n'), new extractor.UniversalUpdater('child.n'))

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`updates nested numeric properties on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(45000)
    const session = new Session({ cacheProtocol, format })
    const name = storage + '-nested-numeric-' + randomUUID()
    const cache = session.getCache(name)
    const codec = format === 'pof' ? new PofContext() : new util.JSONSerializer()
    const observer = new NamedCacheServiceClient(process.env.COHERENCE_SERVER_ADDRESS, credentials.createInsecure())
    let calls = 0, reads = 0, near
    const seed = (key, value) => cache.set(key, format === 'pof' ? asMap(value) : value)
    async function stored (key, expected) {
      const request = new GetRequest().setCache(name).setScope(session.scope).setFormat(format).setKey(codec.serialize(key))
      const reply = await new Promise((resolve, reject) => observer.get(request, { deadline: Date.now() + 10000 }, (e, r) => e ? reject(e) : resolve(r)))
      assert.equal(reply.getPresent(), true)
      assert.deepEqual(plain(codec.deserialize(Buffer.from(reply.getValue_asU8()))), expected)
      reads++
    }
    async function invoke (p, expected) {
      assert.deepEqual(await cache.invoke('one', p), expected)
      calls++
    }
    async function warm (expected) {
      const deadline = Date.now() + 5000
      do {
        assert.deepEqual(plain(await near.get('one')), expected)
        if (near.stats.residentEntries === 1) return
        await new Promise(resolve => setTimeout(resolve, 10))
      } while (Date.now() < deadline)
      assert.fail('Near reader did not retain the confirmed value')
    }
    try {
      near = await cache.near()
      for (const hasLiteral of [false, true]) for (const op of ['increment', 'multiply']) for (const old of [false, true]) {
        const value = document(hasLiteral)
        await seed('one', value)
        await warm(value)
        const invalidations = near.stats.invalidations
        const next = op === 'increment' ? 3 : 6
        await invoke(P[op]('child.n', op === 'increment' ? 1 : 3, old), old ? 2 : next)
        value.child.n = next
        await stored('one', value)
        assert.ok(near.stats.invalidations > invalidations)
        assert.deepEqual(plain(await near.get('one')), value)
      }
      for (const [p, result, edit] of [
        [P.increment('child.inner.n', 2), 5, d => { d.child.inner.n = 5 }],
        [P.multiply('child.inner.n', 2).returnOldValue(), 3, d => { d.child.inner.n = 6 }],
        [P.increment('child.n', 0), 2, () => {}],
        [P.multiply('child.n', 0, true), 2, d => { d.child.n = 0 }],
        [P.increment(literal(), 1), 9, d => { d['child.n'] = 9 }],
        [P.multiply(literal(), 3, true), 8, d => { d['child.n'] = 24 }],
        [P.increment('n', 1, true), 4, d => { d.n = 5 }],
        [P.multiply('n', 2), 8, d => { d.n = 8 }]
      ]) {
        const value = document()
        await seed('one', value)
        await invoke(p, result)
        edit(value)
        await stored('one', value)
      }
      for (const [p, result, storedValue] of [[P.increment(null, 1, true), 4, 5], [P.multiply(null, 2), 8, 8]]) {
        await seed('one', 4)
        await invoke(p, result)
        await stored('one', storedValue)
      }
      const one = document(), other = document()
      other.n = 7; other.child.n = 5
      await seed('one', one); await seed('other', other)
      assert.deepEqual(new Map(await cache.invokeAll(['one'], P.increment('child.n', 1))), new Map([['one', 3]])); calls++
      one.child.n = 3
      await stored('one', one); await stored('other', other)
      assert.deepEqual(new Map(await cache.invokeAll(F.equal('n', 4), P.multiply('child.n', 2, true))), new Map([['one', 3]])); calls++
      one.child.n = 6
      await stored('one', one); await stored('other', other)
      await invoke(P.increment('child.n', 1, true).andThen(P.multiply('child.n', 2)).andThen(P.extract(E.chained('child.n'))), [6, 14, 14])
      one.child.n = 14
      await stored('one', one)
      await invoke(P.increment('child.n', 99).when(F.never()), null)
      await stored('one', one)
      await seed('reuse', 43)
      assert.equal(await cache.get('reuse'), 43)
      await stored('reuse', 43)
      assert.equal(calls, 22); assert.equal(reads, 25)
      console.log('NESTED_NUMERIC', cacheProtocol, format, storage, calls, reads)
    } finally {
      if (near) await near.close()
      observer.close()
      await session.close()
    }
  })
}
