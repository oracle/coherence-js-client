/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { util } = require('../lib')
const { KeySpace } = require('../lib/key-identity')
const { PofContext } = require('../lib/pof-context')

describe('Internal wire key identity', () => {
  const json = new util.JSONSerializer()
  const keys = new KeySpace(json)

  it('matches independent JSON objects in wire order and leaves nested numbers intact', () => {
    const a = Object.freeze({ tenant: 'west', ids: Object.freeze([9007199254740993n, 0n]) })
    const b = { tenant: 'west', ids: [9007199254740993n, 0n] }
    const identity = keys.fromKey(a)
    const lookup = new Map([[identity, 'hit']])
    const bytes = json.serialize(b)
    assert.equal(lookup.get(keys.fromKey(b)), 'hit')
    assert.equal(lookup.get(keys.fromBytes(bytes)), 'hit')
    assert.equal(lookup.has(keys.fromKey({ ids: b.ids, tenant: b.tenant })), false)
    assert.deepEqual(b, a)
    bytes.fill(0)
    b.ids[0]--
    assert.equal(lookup.has(keys.fromKey(b)), false)
    assert.equal(lookup.get(keys.fromKey(a)), 'hit')
    assert.notEqual(new KeySpace(json).fromKey(a), identity)
  })

  it('compares complete keys even for colliding hashes and falsy values', () => {
    // Same 31-based hash as used by the client's public HashMap.
    assert.equal(util.HashMap.hash('Aa'), util.HashMap.hash('BB'))
    const values = ['Aa', 'BB', '', 0, false, 0n, '0']
    const lookup = new Map(values.map(key => [keys.fromKey(key), key]))
    for (const key of values) assert.equal(lookup.get(keys.fromBytes(json.serialize(key))), key)
  })

  it('rejects lossy, cyclic and non-reproducible keys without reading getters', () => {
    const cycle = {}
    cycle.self = cycle
    for (const key of [undefined, null, Number.NaN, Infinity, -0, 2 ** 53, { id: undefined }, [1, , 2],
      cycle, new Proxy({}, {}), new Date(), Buffer.of(1), Uint8Array.of(1), new Map(), { [Symbol()]: 'hidden' },
      { get id () { throw new Error('getter invoked') } }, { '@class': 'math.BigInt', value: '1' }]) {
      assert.throws(() => keys.fromKey(key), TypeError)
    }
    assert.throws(() => keys.fromBytes(Buffer.from('\x15{"id":1,"id":2}')), /round-trip/)
    assert.throws(() => new KeySpace({ format: 'other' }).fromKey(1), /Unsupported/)
  })

  // Java S1 1.0.0 (oracle/coherence#216), framedHex with the external marker.
  it('matches Java Integer, Long, byte[] and Binary frames exactly and owns the bytes', () => {
    const pof = new KeySpace(new PofContext())
    const lookup = new Map()
    for (const [key, hex] of [[1, '154101'], [1n, '154201'], [(1n << 63n) - 1n, '1542bfffffffffffffffff01'],
      [-(1n << 63n), '1542ffffffffffffffffff01'], [Buffer.of(0, 1), '154c020001'], [Uint8Array.of(0, 1), '15584b020001']]) {
      const frame = Buffer.from(hex, 'hex')
      const identity = pof.fromKey(key)
      const received = pof.fromBytes(frame)
      assert.equal(identity, received)
      assert.equal(lookup.has(identity), false)
      lookup.set(identity, hex)
      frame.fill(0)
      if (key instanceof Uint8Array) key.fill(9)
      assert.equal(lookup.get(pof.fromBytes(Buffer.from(hex, 'hex'))), hex)
    }
    // A Double 1 decodes to a JS number that would be re-encoded as Integer.
    assert.throws(() => pof.fromBytes(Buffer.from('15453ff0000000000000', 'hex')), /round-trip/)
    assert.throws(() => pof.fromKey({ id: 1 }), /Unregistered/)
    assert.throws(() => pof.fromKey(1n << 63n), /overflow/)
  })

  it('uses registered POF field indexes for the Java composite-key vector', () => {
    class Key {
      constructor (tenant, id) {
        this.tenant = tenant
        this.id = id
      }
    }
    const space = new KeySpace(new PofContext([{
      typeId: 10001, version: 0, ctor: Key,
      properties: [{ index: 1, name: 'id', type: 'Long' }, { index: 0, name: 'tenant', type: 'String' }]
    }]))
    const id = 9007199254740993n
    const key = Object.freeze(new Key('west', id))
    const identity = space.fromBytes(Buffer.from('15919c0100004e04776573740142818080808080802040', 'hex'))
    assert.equal(space.fromKey(key), identity)
    assert.equal(space.fromKey(Object.assign(Object.create(Key.prototype), { id, tenant: 'west' })), identity)
    assert.notEqual(space.fromKey(new Key('west', id - 1n)), identity)
  })
})
