/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { PofFrame } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { fixture } = require('./near/fixture')
const { CompositeKey, keyType } = require('./pof/portable')

class Key {
  constructor (id) { this.id = id }
}

const codec = new PofContext([{
  typeId: 10001, version: 0, ctor: Key, properties: [{ index: 0, name: 'id', type: 'Integer' }]
}])

function onEncode (edit) {
  const value = [1]
  Object.defineProperty(value, '0', { get () { edit(); return 1 } })
  return value
}

function capture (cache) {
  const requests = []
  cache.client.putAll = (request, metadata, options, reply) => {
    requests.push(request.getEntryList().map(row => [row.getKey_asU8(), row.getValue_asU8()]))
    reply(null)
  }
  return requests
}

describe('gRPC POF setAll preparation', () => {
  it('retains ordered pairs when a value replaces, deletes and adds later entries', async () => {
    const { cache, bytes } = fixture(codec)
    const requests = capture(cache)
    const first = onEncode(() => {
      entries.set('b', 99)
      entries.delete('c')
      entries.set('d', 100)
    })
    const entries = new Map([['a', first], ['b', 7], ['c', null]])
    await cache.setAll(entries)
    assert.equal(entries.get('d'), 100)
    assert.deepEqual(requests, [[
      [bytes('a'), bytes([1])], [bytes('b'), bytes(7)], [bytes('c'), bytes(null)]
    ]])
  })

  for (const encoded of [false, true]) {
    it('snapshots ' + (encoded ? 'encoded' : 'typed') + ' pairs before a key factory runs', async () => {
      const entries = new Map()
      const context = new PofContext([{
        ...keyType,
        create (fields) {
          entries.delete('b')
          entries.set('c', value(99))
          return keyType.create(fields)
        }
      }])
      const { cache, bytes } = fixture(context)
      const requests = capture(cache)
      const value = n => encoded ? new PofFrame(bytes(n)) : n
      const key = new CompositeKey('west', 9007199254740993n)
      entries.set(key, value(0)).set('b', value(7))
      await (encoded ? cache.encoded() : cache).setAll(entries)
      assert.ok(entries.has('c'))
      assert.deepEqual(requests, [[[bytes(key), bytes(0)], [bytes('b'), bytes(7)]]])
    })
  }

  it('fences the exact submitted key even when a value changes the caller’s key', async () => {
    const { cache, bytes, single } = fixture(codec)
    const requests = capture(cache)
    const near = await cache.near()
    const fill = async (id, value) => {
      const count = single.length
      const read = near.get(new Key(id))
      assert.equal(single.length, count + 1)
      single[count].found(value)
      assert.equal(await read, value)
    }
    await fill(42, 1)
    await fill(99, 2)
    const later = new Key(42)
    const first = onEncode(() => { later.id = 99 })
    await cache.setAll(new Map([['a', first], [later, 7]]))
    assert.equal(later.id, 99)
    assert.deepEqual(requests[0][1], [bytes(new Key(42)), bytes(7)])
    assert.equal(near.stats.residentEntries, 1)
    await fill(42, 7)
    assert.equal(await near.get(new Key(99)), 2)
    await near.close()
  })

  for (const [name, key, error] of [
    ['duplicate', new Key(42), /Duplicate POF wire key/],
    ['lossy', Object.assign(new Key(43), { extra: true }), /round-trip/]
  ]) {
    it('rejects a later ' + name + ' key before values, readiness or dispatch', async () => {
      const { cache } = fixture(codec)
      cache.client.waitForReady = cache.client.putAll = assert.fail
      const first = onEncode(() => assert.fail('encoded a value before validating all keys'))
      await assert.rejects(cache.setAll(new Map([['a', first], [new Key(42), 7], [key, 8]])), error)
    })
  }
})
