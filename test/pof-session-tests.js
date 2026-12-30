/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { describe, it } = require('mocha')
const { Options, Session, util, Filters } = require('../lib')
const { KeySpace } = require('../lib/key-identity')
const { NamedCacheClient } = require('../lib/named-cache-client')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')
const { Account, accountType } = require('./pof/account')

const account = new Account('Ada', 42n, 'EUR')
const frame = Buffer.from('15929c0102004e0341646101422a024e0345555240', 'hex')

describe('Native POF session', () => {
  it('leaves JSON as the default and rejects unknown formats before use', async () => {
    assert.equal(new Options().format, 'json')
    assert.throws(() => new Session({ format: 'pofx' }), /No serializer registered/)
    const session = new Session()
    try {
      assert.equal(session.options.format, 'json')
      assert.throws(() => session.getCache('test', 'pofx'), /No serializer registered/)
      assert.equal(session.activeCacheCount, 0)
    } finally {
      await session.close()
    }
  })

  it('snapshots each session’s bindings and locks the selected format', async () => {
    const options = new Options()
    options.format = 'pof'
    options.pofTypes = [{ ...accountType, properties: accountType.properties.map(p => ({ ...p })) }]
    const session = new Session(options)
    try {
      options.pofTypes[0].properties[0].index = 10
      options.pofTypes.length = 0
      session.options.format = 'json'
      session.options.pofTypes = []
      assert.equal(session.options.format, 'pof')
      assert.deepEqual(session.options.pofTypes, [accountType])
      const types = session.options.pofTypes
      for (const v of [types, types[0], types[0].properties, types[0].properties[0]]) {
        assert.ok(Object.isFrozen(v))
      }
    } finally {
      await session.close()
    }
  })

  it('rejects ambiguous, invalid and reserved registrations', () => {
    for (const change of [{ typeId: 21 }, { typeId: 1.5 }, { version: -1 }, { ctor: Object }, { ctor: {} }]) {
      assert.throws(() => new Session({ pofTypes: [{ ...accountType, ...change }] }), /registration/)
    }
    for (const change of [{ ctor: Options }, { typeId: 10003 }]) {
      assert.throws(() => new Session({ pofTypes: [accountType, { ...accountType, ...change }] }), /Duplicate/)
    }
    assert.throws(() => new Session({ pofTypes: [{ ...accountType, properties: new Array(2) }] }), /property/)
    for (const change of [{ index: 1 }, { index: -1 }, { index: 0x7fffffff }, { name: 'currency' }, { name: '__proto__' }, { type: 'x' }]) {
      const properties = [{ ...accountType.properties[0], ...change }, ...accountType.properties.slice(1)]
      assert.throws(() => new Session({ pofTypes: [{ ...accountType, properties }] }), /property/)
    }
  })

  it('uses explicit scalar widths and never guesses a JSON fallback', () => {
    const context = new PofContext()
    for (const value of [null, true, false, '', '大阪 🌍', 0, -0, 1, 1n, 1.25, 9007199254740993n,
      new Uint8Array([21, 2]), Buffer.from([21, 2])]) {
      assert.deepEqual(context.deserialize(context.serialize(value)), value)
    }
    assert.notDeepEqual(context.serialize(1), context.serialize(1n))
    assert.notDeepEqual(context.serialize(Buffer.of(21)), context.serialize(Uint8Array.of(21)))
    assert.throws(() => context.serialize(2147483648), /bigint/)
    assert.throws(() => context.serialize(1n << 63n), /overflow/)
    for (const bad of [undefined, new Date(), {}, Filters.always(), account]) {
      assert.throws(() => context.serialize(bad), /POF/)
    }
    assert.throws(() => context.deserialize(frame), /Unregistered POF type ID 10002/)
    assert.throws(() => context.deserialize(new util.JSONSerializer().serialize(account.owner)))
  })

  it('matches canonical Java keys and values and accepts sparse and compact properties', () => {
    class Key {
      constructor (tenant, id) {
        this.tenant = tenant
        this.id = id
      }
    }
    const context = new PofContext([accountType, {
      typeId: 10001, version: 0, ctor: Key,
      properties: [{ index: 1, name: 'id', type: 'Long' }, { index: 0, name: 'tenant', type: 'String' }]
    }])
    const key = new Key('west', 9007199254740993n)
    assert.equal(context.serialize(key).toString('hex'), '15919c0100004e04776573740142818080808080802040')
    assert.deepEqual(context.serialize(account), frame)
    for (const value of [account, key, new Account(null, 0n, null), new Account('Bob', 1n, '')]) {
      assert.deepEqual(context.deserialize(context.serialize(value)), value)
    }
    assert.throws(() => context.serialize(new Account('Ada', 42, 'EUR')), /Long/)
  })

  it('rejects unknown properties, versions and field types instead of losing data', () => {
    let constructed = 0
    function CheckedAccount () {
      constructed++
    }
    const context = new PofContext([{ ...accountType, ctor: CheckedAccount }])
    const wire = new PofSerializer()
    const node = wire.deserialize(frame)
    const decode = change => context.deserialize(wire.serialize({ ...node, ...change }))
    assert.throws(() => decode({ version: 3 }), /version/)
    assert.throws(() => decode({ fields: [...node.fields, [3, { type: 'null' }]] }), /property/)
    assert.throws(() => decode({ fields: [[1, { type: 'Integer', value: 42 }]] }), /balance/)
    assert.equal(constructed, 0)
    assert.ok(decode({}) instanceof CheckedAccount)
    assert.equal(constructed, 1)
  })

  it('propagates the format to v0 calls and listener INIT, with framed keys and values', () => {
    const context = new PofContext([accountType])
    const factory = new util.RequestFactory('accounts', 'scope', context)
    const put = factory.put('a', account)
    for (const request of [factory.mapEventSubscribe(), factory.mapListenerRequest(true, 'a'),
      factory.get('a'), factory.getAll(['a']), put, factory.putAll(new Map([['a', account]]))]) {
      assert.equal(request.getFormat(), 'pof')
      assert.equal(request.getScope(), 'scope')
    }
    assert.deepEqual(put.getKey_asU8(), Buffer.from('154e0161', 'hex'))
    assert.deepEqual(put.getValue_asU8(), frame)
    for (const value of [false, 0, '', 0n, null]) {
      const bulk = factory.putAll(new Map([['a', value]])).getEntryList()[0]
      assert.deepEqual(factory.put('a', value).getValue_asU8(), context.serialize(value))
      assert.deepEqual(bulk.getValue_asU8(), context.serialize(value))
    }
  })

  it('propagates a proxy serializer failure and cancels a malformed bulk read', async () => {
    const serializer = new PofContext()
    const stream = new EventEmitter()
    let cancelled = false
    stream.cancel = () => { cancelled = true }
    const calls = []
    const cache = Object.assign(Object.create(NamedCacheClient.prototype), {
      serializer, keySpace: new KeySpace(serializer),
      session: { options: { readyTimeoutInMillis: 1000 }, callOptions: () => ({}) },
      requestFactory: new util.RequestFactory('test', '', serializer),
      client: {
        waitForReady: (deadline, done) => setImmediate(done),
        get: (request, metadata, options, done) => {
          calls.push(request.getFormat())
          setImmediate(done, new Error('Proxy has no POF serializer'))
        },
        getAll: request => {
          calls.push(request.getFormat())
          setImmediate(() => {
            stream.emit('data', { getKey_asU8: () => serializer.serialize('a'), getValue_asU8: () => frame })
            stream.emit('end')
          })
          return stream
        }
      }
    })
    await assert.rejects(cache.getOrDefault('a', 0), /Proxy has no POF serializer/)
    await assert.rejects(cache.getAll(['a']), /Unregistered POF type ID/)
    assert.equal(cancelled, true)
    assert.deepEqual(calls, ['pof', 'pof'])
  })
})
