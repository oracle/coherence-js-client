/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { describe, it } = require('mocha')
const { BytesValue } = require('google-protobuf/google/protobuf/wrappers_pb')
const { PofFrame, util } = require('../lib')
const { NamedCacheClient } = require('../lib/named-cache-client')
const { Entry, OptionalValue } = require('../lib/grpc/messages_pb')
const { KeySpace } = require('../lib/key-identity')
const { PofContext } = require('../lib/pof-context')
const { accountType } = require('./pof/account')
const { keyType, CompositeKey } = require('./pof/portable')

const bytes = hex => Buffer.from(hex, 'hex')
const account = bytes('15929c0102004e0341646101422a024e0345555240')
const key = () => new CompositeKey('west', 9007199254740993n)
const wireKey = bytes('15919c0100004e04776573740142818080808080802040')
const nil = bytes('1564')

function fake (rpc, serializer = new PofContext([keyType, {
  ...accountType, create () { throw new Error('Account was materialized') }
}])) {
  return Object.assign(Object.create(NamedCacheClient.prototype), {
    serializer, cacheName: 'accounts', keySpace: new KeySpace(serializer),
    requestFactory: new util.RequestFactory('accounts', 'scope', serializer),
    session: { scope: 'scope', options: {}, callOptions: () => ({}) },
    client: { waitForReady: (_, ready) => ready(), ...rpc }
  })
}

describe('Encoded POF values', () => {
  it('owns the selected input range and each returned copy', () => {
    const source = Buffer.concat([Buffer.of(0), account, Buffer.of(0)])
    const value = new PofFrame(source.subarray(1, -1))
    source.fill(0)
    value.toBuffer().fill(0)
    assert.deepEqual(value.toBuffer(), account)
    assert.deepEqual(new PofFrame(bytes('15150040')).toBuffer(), bytes('15150040'))
  })

  it('rejects other formats, malformed roots and excessive payloads', () => {
    assert.throws(() => fake({}, new util.JSONSerializer()).encoded(), /requires a POF/)
    assert.throws(() => new util.JSONSerializer().serialize(new PofFrame(nil)), /encoded/)
    for (const hex of ['', '4101', '15', '15154101', '1541', '156400', '154e0201', '15939c0100']) {
      assert.throws(() => new PofFrame(bytes(hex)))
    }
    assert.throws(() => new PofFrame(Buffer.alloc(4194305)), /limit/)
    assert.throws(() => new PofFrame('1564'), /bytes/)
  })

  it('keeps ordinary Binary values separate and bypasses application bindings on get and previous', async () => {
    const writes = []
    let response = account
    const cache = fake({
      put (request, _, options, cb) {
        writes.push(request)
        cb(null, new BytesValue().setValue(response))
      },
      get (request, _, options, cb) {
        cb(null, new OptionalValue().setPresent(response !== undefined).setValue(response ?? Buffer.alloc(0)))
      }
    })
    const view = cache.encoded()
    assert.deepEqual((await view.get(key())).toBuffer(), account)
    await assert.rejects(cache.get(key()), /materialized/)
    const previous = await view.set(key(), new PofFrame(account), 1234)
    assert.deepEqual(previous.toBuffer(), account)
    assert.equal(writes[0].getScope(), 'scope')
    assert.equal(writes[0].getFormat(), 'pof')
    assert.equal(writes[0].getTtl(), 1234)
    assert.deepEqual(writes[0].getKey_asU8(), wireKey)
    assert.deepEqual(writes[0].getValue_asU8(), account)
    response = nil
    assert.deepEqual((await view.get(key())).toBuffer(), nil)
    assert.deepEqual((await view.set(key(), previous)).toBuffer(), nil)
    response = Buffer.alloc(0)
    assert.equal(await view.set(key(), previous), null)
    await assert.rejects(view.get(key()), /Truncated/)
    await cache.set(key(), account)
    assert.deepEqual(writes.at(-1).getValue_asU8(), new PofContext().serialize(account))
    response = undefined
    assert.equal(await view.get(key()), null)
  })

  it('validates every entry and rejects collisions and unregistered keys before dispatch', async () => {
    let calls = 0
    const unexpected = () => { ++calls; throw new Error('unexpected call') }
    const cache = fake({ put: unexpected, putAll: unexpected, get: unexpected })
    const view = cache.encoded()
    const value = new PofFrame(account)
    await assert.rejects(cache.set(key(), value), /Unregistered/)
    await assert.rejects(view.set(key(), account), /PofFrame/)
    await assert.rejects(view.setAll(new Map([[key(), value], [true, undefined]])), /PofFrame/)
    await assert.rejects(view.setAll(new Map([[key(), value], [key(), value]])), /Duplicate/)
    for (const bad of [null, value]) {
      await assert.rejects(view.get(bad), /POF/)
    }
    for (const method of ['getAssociatedKey', 'getPartitionId']) {
      const routed = Object.assign(Object.create(CompositeKey.prototype), key(), { [method]: () => 42 })
      await assert.rejects(view.set(routed, value), /Unsupported POF key routing/)
    }
    assert.equal(calls, 0)
  })

  it('preserves canonical keys and frame ownership for partial bulk reads and writes', async () => {
    const stream = new EventEmitter()
    let entries
    const view = fake({
      putAll (request, _, options, cb) {
        entries = request.getEntryList()
        cb(null)
      },
      getAll () { return stream }
    }).encoded()
    const keys = [1, 1n, true, key()]
    await view.setAll(new Map(keys.map(k => [k, new PofFrame(account)])))
    assert.deepEqual(entries.map(e => e.getKey_asU8()), [bytes('154101'), bytes('154201'), bytes('154a01'), wireKey])
    for (const row of entries) assert.deepEqual(row.getValue_asU8(), account)
    const pending = view.getAll([...keys, 'missing'])
    for (const row of entries) {
      stream.emit('data', row)
      row.getValue_asU8().fill(0)
    }
    stream.emit('end')
    const result = await pending
    assert.equal(result.size, 4)
    assert.equal(result.has('missing'), false)
    for (const k of [1, 1n, true, key()]) assert.deepEqual(result.get(k).toBuffer(), account)
  })

  it('rejects and cancels a bulk read if any value is malformed', async () => {
    const stream = new EventEmitter()
    let cancelled = false
    stream.cancel = () => { cancelled = true }
    const pending = fake({ getAll () { return stream } }).encoded().getAll([key()])
    stream.emit('data', new Entry().setKey(wireKey).setValue(bytes('1541')))
    stream.emit('end')
    await assert.rejects(pending, /Truncated/)
    assert.ok(cancelled)
  })
})
