/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { it } = require('mocha')
const { Session, Filters } = require('../../lib')
const { CompositeKey, keyType, boxedKeyType } = require('./portable')

// POF storage preserves both encodings. Conversion to a Java key can normalize them.
it('rejects mismatched POF keys in filtered, paged and streamed reads and keeps the session usable', async function () {
  this.timeout(20000)
  const writer = new Session({ format: 'pof', pofTypes: [boxedKeyType] })
  const reader = new Session({ format: 'pof', pofTypes: [keyType] })
  try {
    const name = 'pof-js-identity-' + randomUUID()
    const boxed = writer.getCache(name)
    const primitive = reader.getCache(name)
    const one = new CompositeKey('west', 1n)
    await boxed.set(one, 'one')
    assert.deepEqual(await Array.fromAsync(boxed.streamKeys()), [one])
    const reads = [
      () => Array.fromAsync(primitive.streamKeys()),
      () => Array.fromAsync(primitive.streamEntries()),
      async () => Array.fromAsync(await primitive.keys()),
      async () => Array.fromAsync(await primitive.entries()),
      () => primitive.keys(Filters.always()),
      () => primitive.entries(Filters.always())
    ]
    for (const read of reads) await assert.rejects(read(), /round-trip/)
    assert.equal(await boxed.delete(one), 'one')

    const shared = new CompositeKey('west', 42n)
    await boxed.set(shared, 'answer')
    assert.deepEqual(await Array.fromAsync(primitive.streamKeys()), [shared])
    assert.equal(await primitive.delete(shared), 'answer')
  } finally {
    await Promise.all([reader.close(), writer.close()])
  }
})
