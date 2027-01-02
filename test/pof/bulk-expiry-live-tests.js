/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { it } = require('mocha')
const { PofFrame } = require('../../lib')
const { withProcessorScenario } = require('./processor-scenario')

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) {
  for (const encoded of format === 'pof' ? [false, true] : [false]) for (const storage of ['java', 'pof']) {
    const mode = encoded ? 'encoded' : 'typed'
    it(`rejects unsupported bulk expiry on ${cacheProtocol} ${format} ${mode} with ${storage} storage`, async function () {
      this.timeout(20000)
      await withProcessorScenario({ prefix: 'bulk-expiry', cacheProtocol, format, storage }, async ({ cache, near, observer, before }) => {
        const target = encoded ? cache.encoded() : cache
        const value = v => encoded ? new PofFrame(cache.getSerializer().serialize(v)) : v
        const entries = new Map([['one', value(42)]])
        const ready = cache.client.waitForReady
        const putAll = cache.client.putAll
        try {
          cache.client.waitForReady = cache.client.putAll = assert.fail
          for (const ttl of [600, -1]) {
            await assert.rejects(target.setAll(entries, ttl), { name: 'TypeError', message: /bulk expiry/ })
          }
          assert.equal(await near.get('one'), 7)
          assert.equal(near.stats.invalidations, before)
        } finally {
          cache.client.waitForReady = ready
          cache.client.putAll = putAll
        }
        await observer.assertStored('one', 7)
        for (const args of [[], [undefined], [0], [-0]]) {
          await target.setAll(new Map([['one', value(0)], ['other', value(null)]]), ...args)
          await observer.assertStored('one', 0)
          await observer.assertStored('other', null)
          assert.equal(await near.get('one'), 0)
        }
        console.log('GRPC_BULK_EXPIRY', cacheProtocol, format, mode, storage, observer.reads)
      })
    })
  }
}
