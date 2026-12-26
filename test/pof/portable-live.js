/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Live S1 peer check. Run against a fresh, Java-seeded pof-* cache (see README).
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { Session, event } = require('../../lib')
const { Account } = require('./account')
const { CompositeKey, keyType, AccountV1, v1, v2 } = require('./portable')

const key = (id = 9007199254740993n) => new CompositeKey('west', id)

async function run (name) {
  if (!name?.startsWith('pof-')) throw new TypeError('Supply a fresh pof-* fixture cache name')
  const old = new Session({ format: 'pof', pofTypes: [keyType, v1] })
  const current = new Session({ format: 'pof', pofTypes: [keyType, v2] })
  try {
    const writer = old.getCache(name)
    const reader = current.getCache(name)
    const account = await writer.get(key())
    assert.deepEqual(account, new AccountV1('Ada', 42n))
    account.balance++
    assert.deepEqual(await writer.set(key(), account), new AccountV1('Ada', 42n))
    const updated = new Account('Ada', 43n, 'EUR')
    assert.deepEqual(await reader.get(key()), updated)
    const bob = new Account('Bob', 7n, 'GBP')
    const next = 9007199254740994n
    await reader.setAll(new Map([[key(next), bob]]))
    const values = await reader.getAll([key(), key(next), key(0n)])
    assert.equal(values.size, 2)
    assert.deepEqual(values.get(key()), updated)
    assert.deepEqual(values.get(key(next)), bob)
    assert.equal(values.has(key(0n)), false)
    for (const k of values.keys()) assert.ok(Object.isFrozen(k))
    const listener = new event.MapListener()
    await reader.addMapListener(listener, key())
    const update = once(listener, event.MapEventType.UPDATE, { signal: AbortSignal.timeout(10000) })
    await reader.set('update', 'ready')
    const [change] = await update
    assert.deepEqual(change.key, key())
    assert.deepEqual(change.oldValue, updated)
    assert.deepEqual(change.newValue, new Account('Ada', 44n, 'EUR'))
    await reader.removeMapListener(listener, key())
    assert.equal(await reader.size, 3)
    console.log(name + ' passed Java read, v1 edit, bulk key lookup and Java listener update')
  } finally {
    await Promise.all([old.close(), current.close()])
  }
}

run(process.argv[2]).catch(error => {
  console.error(error)
  process.exitCode = 1
})
