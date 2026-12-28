/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Runs outside the measured S2 intervals. Java has seeded four distinct keys.
const assert = require('node:assert/strict')
const { Session, PofFrame, Processors, extractor } = require('../../lib')
const { accountType, Account } = require('./account')
const { keyType, CompositeKey } = require('./portable')

const frame = hex => new PofFrame(Buffer.from(hex, 'hex'))
const account = balance => new Account('Ada', BigInt(balance), 'EUR')
const key = () => new CompositeKey('west', 9007199254740993n)
const original = '15929c0102004e0341646101422a024e0345555240'
const next = '15929c0102004e0341646101422b024e0345555240'

async function exchange (cache) {
  const raw = cache.encoded()
  const keys = [1, 1n, true, key()]
  const rows = await raw.getAll([...keys, 'missing'])
  assert.equal(rows.size, 4)
  assert.equal(await raw.get('missing'), null)
  assert.equal(rows.has('missing'), false)
  for (const k of [1, 1n, true, key()]) {
    const value = rows.get(k)
    value.toBuffer().fill(0)
    assert.equal(value.toBuffer().toString('hex'), original)
    assert.deepEqual(await cache.get(k), account(42))
  }
  const previous = await raw.set(key(), frame(next))
  assert.equal(previous.toBuffer().toString('hex'), original)
  await raw.setAll(new Map([[1, frame(next)], [1n, frame(original)]]))
  assert.deepEqual(await cache.set(true, account(44)), account(42))
  assert.equal((await raw.get(key())).toBuffer().toString('hex'), next)
  const typed = await cache.getAll(keys)
  assert.deepEqual([1, 1n, true, key()].map(k => typed.get(k)), [43, 42, 44, 43].map(account))
  assert.equal(await cache.size, 4)

  // Java checks the updated Long-keyed Account before removing it.
  assert.equal(await cache.invoke(1n, Processors.update(new extractor.PofUpdater(1), 43n)), true)
  assert.equal((await raw.get(1n)).toBuffer().toString('hex'), next)
}

async function validate (cache, matching) {
  const view = cache.encoded()
  const valid = frame(original)
  assert.equal(await view.set('a', valid), null)
  for (const [hex, error] of [
    ['15939c010040', /Unregistered POF type ID 10003/],
    ['15929c0102004e03416461014e0378797a40', /Unexpected POF type for balance/]
  ]) {
    const opaque = frame(hex)
    if (matching) {
      assert.equal((await view.set('a', opaque)).toBuffer().toString('hex'), original)
      assert.equal((await view.get('a')).toBuffer().toString('hex'), hex)
      await assert.rejects(cache.get('a'), error)
      assert.equal((await view.set('a', valid)).toBuffer().toString('hex'), hex)
    } else {
      // Materialization is required for the service's Java serializer.
      await assert.rejects(view.set('a', opaque), err => Number.isInteger(err.code) && err.code !== 0)
    }
    assert.deepEqual(await cache.get('a'), account(42))
    assert.equal((await view.set('a', valid)).toBuffer().toString('hex'), original)
  }
  assert.equal(await cache.size, 1)
  if (matching) {
    const nil = frame('1564')
    assert.equal(await view.set('nil', nil), null)
    assert.equal((await view.get('nil')).toBuffer().toString('hex'), '1564')
    assert.equal((await view.set('nil', valid)).toBuffer().toString('hex'), '1564')
    await cache.set('binary', valid.toBuffer())
    assert.deepEqual(await cache.get('binary'), valid.toBuffer())
    assert.notDeepEqual((await view.get('binary')).toBuffer(), valid.toBuffer())
  }
}

async function run (host, port, name) {
  const session = new Session({
    address: host + ':' + port, tls: { enabled: false }, format: 'pof', pofTypes: [keyType, accountType],
    readyTimeoutInMillis: 10000, requestTimeoutInMillis: 15000
  })
  try {
    await exchange(session.getCache(name))
    await validate(session.getCache('pof-check-' + name), true)
    await validate(session.getCache('java-check-' + name), false)
    console.log('Java key exchange, partial bulk, ownership, null and negative controls passed')
  } finally {
    await session.close()
  }
}

run(...process.argv.slice(2)).catch(error => {
  console.error(error)
  process.exitCode = 1
})
