/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { describe, it } = require('mocha')
const { Session } = require('../../lib')
const { digest, tagged, intervals } = require('./future')
const frames = require('./fixtures')('Future', digest)

async function checkValues (storage, cases) {
  const session = new Session({ format: 'pof' })
  try {
    const cache = session.getCache(storage + '-js-tagged-' + randomUUID())
    const values = new Map(Object.entries(cases))
    await cache.setAll(values)
    const rows = await cache.getAll(values.keys())
    assert.equal(rows.size, values.size)
    const encoded = cache.encoded()
    for (const [key, value] of values) {
      assert.deepEqual(rows.get(key), value, key)
      assert.deepEqual(await cache.get(key), value, key)
      assert.deepEqual((await encoded.get(key)).toBuffer(), frames[key], key)
      assert.deepEqual(await cache.set(key, 0), value, key)
      assert.equal(await cache.delete(key), 0, key)
    }
  } finally {
    await session.close()
  }
}

describe('Tagged Java POF values', function () {
  this.timeout(15000)
  for (const storage of ['pof', 'java']) {
    it('preserves Character, BigDecimal, Object[] and sparse values on ' + storage + ' storage',
      () => checkValues(storage, tagged))
  }

  it('preserves year-month, time and day-time intervals on pof storage',
    () => checkValues('pof', intervals))
})
