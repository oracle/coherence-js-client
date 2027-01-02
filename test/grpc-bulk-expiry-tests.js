/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { PofFrame, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { CacheClient } = require('../lib/v1/cache-client')
const { unpack } = require('../lib/v1/protocol')
const { fixture } = require('./near/fixture')

function setup (version, format, encoded) {
  const codec = format === 'pof' ? new PofContext() : new util.JSONSerializer()
  const f = fixture(codec)
  const writes = []
  if (version === 'v0') {
    f.cache.client.putAll = (request, headers, options, reply) => {
      writes.push({ ttl: request.getTtl(), entries: request.getEntryList().map(e => [e.getKey_asU8(), e.getValue_asU8()]) })
      reply(null)
    }
  } else {
    const client = new CacheClient(f.cache.session, 'near', format, f.cache.keySpace, () => {})
    client.acquire = () => ({
      async execute (type, payload) {
        assert.equal(type, 'PutAll')
        const data = unpack('coherence.cache.v1.PutAllRequest', payload)
        writes.push({ ttl: Number(data.ttl ?? 0), entries: data.entries.map(e => [e.key, e.value]) })
      }
    })
    f.cache.client.putAll = client.putAll
  }
  return { ...f, codec, writes, target: encoded ? f.cache.encoded() : f.cache,
    value: v => encoded ? new PofFrame(codec.serialize(v)) : v }
}

describe('gRPC bulk expiry arguments', () => {
  for (const version of ['v0', 'v1']) for (const format of ['json', 'pof']) {
    for (const encoded of format === 'pof' ? [false, true] : [false]) {
      const name = version + ' ' + format + (encoded ? ' encoded' : ' typed')

      it(name + ' rejects unsupported expiry on populated and empty maps', async () => {
        const { target, value, writes } = setup(version, format, encoded)
        for (const ttl of [600, -1, -2, 0.5, NaN, Infinity, null, false, '0', 0n, {}]) {
          for (const entries of [new Map(), new Map([['one', value(7)]])]) {
            await assert.rejects(target.setAll(entries, ttl), { name: 'TypeError', message: /bulk expiry/ })
          }
        }
        assert.equal(writes.length, 0)
      })

      it(name + ' rejects before iteration, readiness and near invalidation', async () => {
        const { cache, target, value, single, writes } = setup(version, format, encoded)
        const near = await cache.near()
        try {
          const pending = near.get('one')
          single[0].found(7)
          assert.equal(await pending, 7)
          const before = near.stats.invalidations
          const entries = new Map([['one', value(42)]])
          entries[Symbol.iterator] = () => assert.fail('iterated unsupported write')
          cache.client.waitForReady = () => assert.fail('waited for unsupported write')
          for (const ttl of [600, -1]) {
            await assert.rejects(target.setAll(entries, ttl), { name: 'TypeError', message: /bulk expiry/ })
          }
          assert.equal(await near.get('one'), 7)
          assert.equal(single.length, 1)
          assert.equal(near.stats.invalidations, before)
          assert.equal(writes.length, 0)
        } finally {
          await near.close()
        }
      })

      it(name + ' preserves omitted, undefined and zero defaults on the wire', async () => {
        const { target, codec, value, writes } = setup(version, format, encoded)
        const entries = new Map([['one', value(0)], ['nil', value(null)]])
        for (const args of [[], [undefined], [0], [-0]]) {
          await target.setAll(entries, ...args)
        }
        assert.equal(writes.length, 4)
        for (const write of writes) {
          assert.equal(write.ttl, 0)
          assert.deepEqual(write.entries.map(([k, v]) => [codec.deserialize(k), codec.deserialize(v)]),
            [['one', 0], ['nil', null]])
        }
      })
    }
  }
})
