/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { pof, PofFrame, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')
const { KeySpace } = require('../lib/key-identity')
const { Account, accountType } = require('./pof/account')
const { frames, values, editUniform } = require('./pof/uniform')

function roundTrip (value) {
  assert.deepEqual(pof.decode(pof.encode(value)), value)
}

describe('Uniform POF containers', () => {
  it('matches every shared Java uniform root and retains all 22 edited fields', () => {
    assert.deepEqual(Object.keys(values), Object.keys(frames))
    assert.equal(editUniform().length, 22)
    for (const [name, bytes] of Object.entries(frames)) {
      assert.deepEqual(pof.encode(values[name]).toBuffer(), bytes, name)
      assert.deepEqual(pof.decode(new PofFrame(bytes)), values[name], name)
      for (let end = 0; end < bytes.length; end++) {
        assert.throws(() => new PofFrame(bytes.subarray(0, end)), name)
      }
    }
  })

  it('preserves each intrinsic scalar width in maps and sparse arrays', () => {
    for (const set of Object.values(values)) {
      if (!(set instanceof pof.UniformCollection) || set.values.length === 0) continue
      const type = set.elementType
      roundTrip(new pof.UniformMap(type, set.values.map(v => [v, v]), type))
      roundTrip(new pof.SparseArray(100, [[1, set.values[0]], [90, set.values[1]]], type))
    }
    roundTrip(new pof.UniformMap('Double', [[-0, null], [new pof.Float64(0), 'positive']]))
    roundTrip(new pof.UniformCollection('Float', [new pof.Float32(Number.NaN)]))
  })

  it('retains empty declarations and copies membership and pair order', () => {
    const empty = [new pof.UniformCollection('String', []), values.empty, [],
      new pof.ObjectArray([], 'String'), new pof.ObjectArray([]),
      new pof.SparseArray(0, [], 'Long'), new pof.SparseArray(0, []),
      new pof.UniformMap('Long', []), new pof.UniformMap('Long', [], 'String'), new Map()]
    for (const value of empty) roundTrip(value)
    assert.equal(new Set(empty.map(v => pof.encode(v).toBuffer().toString('hex'))).size, empty.length)
    const items = ['first', 'last']
    const pairs = [['a', 1]]
    const list = new pof.UniformCollection('String', items)
    const map = new pof.UniformMap('String', pairs, 'Integer')
    items.pop()
    pairs[0][1]++
    pairs.push(['b', 3])
    assert.deepEqual(list.values, ['first', 'last'])
    assert.deepEqual(map.entries, [['a', 1]])
    assert.ok(Object.isFrozen(list.values) && Object.isFrozen(map.entries) && Object.isFrozen(map.entries[0]))
  })

  it('binds uniform properties and validates tagged nested values before invoking factories', () => {
    const context = new PofContext([accountType])
    const data = new pof.UniformMap('String', [['key', new Account('Ada', 42n, 'EUR')], ['absent', null]])
    const bytes = context.serialize(data)
    assert.deepEqual(context.deserialize(bytes), data)
    assert.throws(() => new PofContext().deserialize(bytes), /10002/)
    const bad = new pof.UniformMap('Integer', [[0, new pof.UserType(10002, 2, [])], [1, new pof.UserType(10003, 0, [])]])
    let calls = 0
    const create = () => {
      calls++
      return {}
    }
    const checked = new PofContext([{ ...accountType, create }])
    assert.throws(() => checked.deserialize(pof.encode(bad).toBuffer()), /10003/)
    assert.equal(calls, 0)
    for (const name of ['strings', 'keys', 'map', 'sparse', 'bigArray']) {
      const extra = values[name]
      const field = { name: 'extra', type: extra.type, index: 3, boxed: true }
      const schema = new PofContext([{ ...accountType, version: 3, properties: [...accountType.properties, field] }])
      const account = new Account('Ada', 43n, 'EUR')
      account.extra = extra
      const record = schema.serialize(account)
      assert.deepEqual(schema.deserialize(record), account)
      assert.deepEqual(schema.deserializeResult(record), account)
      assert.deepEqual(context.deserializeResult(frames[name]), extra)
      account.extra = 1
      assert.throws(() => schema.serialize(account), /extra/)
    }
  })

  it('rejects unknown declarations, implicit null fallback and numeric coercion', () => {
    for (const type of ['toString', '__proto__', 'Date', 'Object[]', null, 1]) {
      assert.throws(() => new pof.UniformCollection(type, []))
      assert.throws(() => new pof.UniformMap('Long', [], type))
      assert.throws(() => new pof.SparseArray(1, [], type))
    }
    assert.throws(() => new pof.ObjectArray([], 'Integer'))
    for (const pair of [null, [], [null, 1], [1, undefined], [1, 2, 3]]) {
      assert.throws(() => new pof.UniformMap('Integer', [pair]))
    }
    for (const value of [
      new pof.UniformCollection('Boolean', [1]), new pof.UniformCollection('String', [null]),
      new pof.UniformCollection('Double', [1]), new pof.UniformCollection('Binary', [Uint8Array.of(1)]),
      new pof.UniformCollection('BigInteger', [1n]), new pof.SparseArray(1, [[0, null]], 'Long'),
      new pof.ObjectArray([new pof.Char('a')], 'String'), new pof.ObjectArray([null], 'String'),
      new pof.UniformMap('String', [['key', null]], 'String'), new pof.UniformMap('Integer', [[1, 1]], 'Long'),
      new pof.UniformMap('Long', [[1, null]])
    ]) assert.throws(() => pof.encode(value), /uniform/)
  })

  it('rejects duplicate keys by value on both the typed and encoded paths', () => {
    for (const [type, key, other] of [
      ['Binary', Buffer.of(1), Buffer.of(1)], ['Char', new pof.Char('a'), new pof.Char('a')],
      ['Float', new pof.Float32(Number.NaN), new pof.Float32(Number.NaN)], ['String', '', '']
    ]) {
      const map = new pof.UniformMap(type, [[key, 1], [other, 2]])
      assert.throws(() => pof.encode(map), /Duplicate/)
    }
    for (const hex of ['155c4e02016164016164', '155d4c4102016101016102']) {
      assert.throws(() => new PofFrame(Buffer.from(hex, 'hex')), /Duplicate/)
    }
  })

  it('rejects invalid headers, sparse positions and malformed payloads', () => {
    for (const hex of ['15564040', '15564a0102', '15564e0140', '15560100', '155a4e01010040',
      '155a4e020000000040', '155a4e020100000040', '155d4e41020000', '155d4e6400', '155843010000']) {
      const bytes = Buffer.from(hex, 'hex')
      assert.throws(() => new PofFrame(bytes), hex)
      assert.throws(() => new PofContext().deserialize(bytes), hex)
    }
  })

  it('counts sparse holes, both map slots and child depth against shared limits', () => {
    for (const [name, maxElements] of [['strings', 3], ['sparse', 18], ['map', 4], ['keys', 6], ['bigArray', 2]]) {
      const frame = frames[name]
      const wire = new PofSerializer({ maxElements })
      const node = wire.deserialize(frame)
      assert.deepEqual(wire.serialize(node), frame)
      for (const limits of [{ maxElements: maxElements - 1 }, { maxDepth: 0 }, { maxBytes: frame.length - 1 }]) {
        const limited = new PofSerializer(limits)
        assert.throws(() => limited.serialize(node))
        assert.throws(() => limited.deserialize(frame))
      }
    }
    const nested = []
    nested.push(new pof.UniformMap('String', [['cycle', nested]]))
    assert.throws(() => pof.encode(nested), /Cyclic/)
    assert.throws(() => pof.encode([new pof.SparseArray(100000, [], 'Integer')]), /count/)
  })

  it('keeps uniform containers out of cache keys and JSON', () => {
    const keys = new KeySpace(new PofContext())
    for (const value of [values.strings, values.map, values.keys, values.sparse, values.bigArray]) {
      assert.throws(() => keys.fromKey(value), /key/)
      assert.throws(() => keys.fromBytes(pof.encode(value).toBuffer()), /key/)
      assert.throws(() => new util.JSONSerializer().serialize(value), /POF/)
    }
  })
})
