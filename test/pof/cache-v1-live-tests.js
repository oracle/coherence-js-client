/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { readFileSync } = require('node:fs')
const { it } = require('mocha')
const { Session, PofFrame, Filters, Extractors, Aggregators, Processors, event } = require('../../lib')
const { duringGap } = require('../view/recovery')

const { Account, accountType } = require('./account')
const manifest = require('./manifest')(readFileSync(process.env.S1_MANIFEST))
const frame = hex => new PofFrame(Buffer.from(hex, 'hex'))
const sample = frame(manifest.vectors.find(row => row.id === 'account-v2').framedHex)

const id = Extractors.identity()
const positive = Filters.greater(id, 0)
const extract = Processors.extract(id)
const all = rows => Array.fromAsync(rows)

async function operations (cache, peer) {
  assert.deepEqual(await Promise.all([cache.ready, cache.empty, cache.size]), [true, true, 0])
  assert.equal(await cache.getOrDefault('a', 'absent'), 'absent')
  assert.equal(await cache.set('a', 1), null)
  assert.equal(await cache.set('a', 2), 1)
  assert.equal(await peer.get('a'), 2)
  assert.equal(await cache.setIfAbsent('a', 3), 2)
  await assert.rejects(cache.setIfAbsent('blocked', 1, -1), /expiry/)
  assert.equal(await peer.has('blocked'), false)
  assert.equal(await cache.replace('a', 3), 2)
  assert.equal(await cache.replaceMapping('a', 3, 4), true)
  assert.equal(await cache.removeMapping('a', 3), false)
  assert.equal(await cache.removeMapping('a', 4), true)
  assert.equal(await cache.setIfAbsent('b', 5), null)
  assert.equal(await cache.delete('b'), 5)
  await cache.setAll(new Map([['x', 1], ['y', 1], ['z', -2], ['null', null]]))
  assert.equal(await cache.getOrDefault('null', 'absent'), null)
  assert.deepEqual(await Promise.all([cache.has('x'), cache.hasEntry('x', 1), cache.hasValue(-2)]), [true, true, true])
  const bulk = await cache.getAll(['x', 'null', 'missing'])
  assert.equal(bulk.size, 2)
  assert.equal(bulk.get('x'), 1)
  assert.equal(bulk.get('null'), null)
  await cache.delete('null')
  assert.equal(await cache.invoke('z', extract), -2)
  assert.equal(await cache.invoke('missing', extract), null)
  assert.deepEqual(new Map(await cache.invokeAll(['x', 'z'], extract)), new Map([['x', 1], ['z', -2]]))
  assert.equal((await cache.invokeAll(positive, extract)).size, 2)
  await cache.addIndex(id, true)
  assert.equal(await cache.aggregate(Aggregators.count()), 3)
  assert.equal(await cache.aggregate(positive, Aggregators.count()), 2)
  assert.equal(await cache.aggregate([], Aggregators.count()), 0)
  assert.equal(await cache.aggregate(['z'], Aggregators.count()), 1)
  assert.deepEqual((await all(cache.streamKeys(positive))).sort(), ['x', 'y'])
  assert.deepEqual(await all(cache.streamValues(positive)), [1, 1])
  assert.deepEqual((await all(cache.streamEntries(positive))).map(e => e.key).sort(), ['x', 'y'])
  await cache.removeIndex(id)
  assert.deepEqual((await all(await cache.keys())).sort(), ['x', 'y', 'z'])
  assert.deepEqual((await all(await cache.values())).sort(), [-2, 1, 1])
  assert.equal((await all(await cache.entries())).length, 3)
  const stream = cache.streamEntries()
  assert.equal((await stream.next()).done, false)
  await stream.close()
  assert.equal(await cache.size, 3)
  await cache.clear()
  assert.equal(await peer.empty, true)
}

async function portable (cache, peer) {
  const raw = cache.encoded()
  await raw.setAll(new Map([['account', sample], ['nil', frame('1564')]]))
  const result = await raw.getAll(['account', 'nil', 'missing'])
  assert.equal(result.size, 2)
  assert.deepEqual(result.get('nil').toBuffer(), frame('1564').toBuffer())
  assert.deepEqual(result.get('account').toBuffer(), sample.toBuffer())
  assert.deepEqual(await peer.get('account'), new Account('Ada', 42n, 'EUR'))
  await cache.set('account', new Account('Ada', 9007199254740993n, 'EUR'))
  assert.equal((await peer.get('account')).balance, 9007199254740993n)
  await cache.clear()
}

async function recovery (cache, peer) {
  await peer.set('k', 1)
  const front = await cache.near()
  const view = await cache.view(positive)
  const listener = new event.MapListener()
  const signal = AbortSignal.timeout(15000)
  await cache.addMapListener(listener, 'k')
  try {
    assert.equal(await front.get('k'), 1)
    assert.equal(view.get('k'), 1)
    await duringGap(cache, view, () => peer.set('k', 2))
    assert.equal(view.get('k'), 2)
    assert.equal(await front.get('k'), 2)
    const updated = once(listener, 'update', { signal })
    await peer.set('k', 3)
    const [change] = await updated
    assert.equal(change.newValue, 3)
    assert.equal(change.expired, false)
    assert.equal(await front.get('k'), 3)
    const removed = once(listener, 'delete', { signal })
    await cache.set('k', 4, 500)
    assert.equal((await removed)[0].expired, true)
  } finally {
    await cache.removeMapListener(listener, 'k')
    await view.close()
    await front.close()
  }
}

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    it('exchanges CacheService v1 with v0 on ' + format + ' to ' + storage, async function () {
      this.timeout(30000)
      const pofTypes = format === 'pof' ? [accountType] : []
      const session = new Session({ cacheProtocol: 'v1', format, pofTypes, requestTimeoutInMillis: 8000 })
      const other = new Session({ cacheProtocol: 'v0', format, pofTypes })
      const name = storage + '-v1-' + randomUUID()
      try {
        const cache = session.getCache(name)
        const peer = other.getMap(name)
        await operations(cache, peer)
        if (format === 'pof') await portable(cache, peer)
        await recovery(cache, peer)
        await peer.set('a', 42)
        await cache.truncate()
        assert.equal(await peer.empty, true)
        const destroyed = once(cache, event.MapLifecycleEvent.DESTROYED, { signal: AbortSignal.timeout(8000) })
        await peer.destroy()
        await destroyed
        assert.equal(cache.destroyed, true)
        const fresh = session.getCache(name)
        await fresh.set('x', 7)
        assert.equal(await fresh.get('x'), 7)
        await fresh.destroy()
        assert.equal(fresh.destroyed, true)
      } finally {
        await Promise.all([session.close(), other.close()])
      }
    })
  }
}
