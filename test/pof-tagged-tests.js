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
const { KeySpace } = require('../lib/key-identity')
const { accountType } = require('./pof/account')
const { digest, tagged, intervals } = require('./pof/future')
const frames = require('./pof/fixtures')('Future', digest)
const cases = { ...tagged, ...intervals }

function roundTrip (value) {
  assert.deepEqual(pof.decode(pof.encode(value)), value)
}

describe('Typed POF characters, decimals, tagged arrays and intervals', () => {
  it('reads and writes every Java root and indexed record as typed data', () => {
    assert.equal(Object.keys(frames).length, 66)
    for (const [name, bytes] of Object.entries(frames)) {
      const value = pof.decode(new PofFrame(bytes))
      assert.deepEqual(pof.encode(value).toBuffer(), bytes, name)
    }

    for (const [name, value] of Object.entries(cases)) {
      assert.deepEqual(pof.encode(value).toBuffer(), frames[name], name)
      assert.deepEqual(pof.decode(new PofFrame(frames[name])), value, name)
      const type = value instanceof pof.BigDecimal ? 'BigDecimal' : value.type
      const extra = { name: 'extra', type, index: 3, boxed: true }
      const context = new PofContext([{ ...accountType, version: 3, properties: [...accountType.properties, extra] }])
      const bytes = frames['suffix_' + name]
      const record = context.deserialize(bytes)
      assert.deepEqual(record.extra, value, name)
      assert.deepEqual(context.deserializeResult(bytes).extra, value, name)
      assert.deepEqual(context.serialize(record), bytes, name)
      record.extra = null
      assert.equal(context.deserialize(context.serialize(record)).extra, null)
      record.extra = 1
      assert.throws(() => context.serialize(record), /extra/)
    }
  })

  it('distinguishes a standalone Java Character from strings and char[] units', () => {
    for (const char of ['\0', 'A', '£', '€', '\ufeff', '\uffff']) {
      const value = new pof.Char(char)
      roundTrip(value)
      assert.ok(value instanceof pof.Character)
      assert.notDeepEqual(pof.encode(value).toBuffer(), pof.encode(char).toBuffer())
    }
    for (const value of ['', 'ab', '🥁', '\ud800', '\udfff', 0, null]) {
      assert.throws(() => new pof.Character(value), /Char/)
    }
    roundTrip(new pof.CharArray('\udfff'))
  })

  it('preserves decimal precision, trailing zeroes, negative scales and wider wire types', () => {
    assert.equal(tagged.decimal.toDecimal().toFixed(4), '1234.5600')
    assert.equal(tagged.decimal128.toDecimal().toFixed(9), '1234567890123456789.123456789')
    for (const [bits, digits, maximum] of [[32, 7, 96], [64, 16, 384], [128, 34, 6144]]) {
      const limit = 10n ** BigInt(digits)
      for (const scale of [1 - maximum, maximum]) {
        for (const coefficient of [limit - 1n, 1n - limit]) {
          const value = new pof.BigDecimal(coefficient, scale)
          assert.equal(value.bits, bits)
          roundTrip(value)
        }
      }
      roundTrip(new pof.BigDecimal(0n, 4, bits))
      roundTrip(new pof.BigDecimal(-1n, -2, bits))
      for (const [n, scale] of [[limit, 0], [-limit, 0], [0n, -maximum], [1n, maximum + 1]]) {
        assert.throws(() => new pof.BigDecimal(n, scale, bits), /decimal/)
      }
    }
    for (const args of [[1, 0], [1n, 0.1], [1n, 6145], [1n, 0, 8], [Number.NaN, 0], [10n ** 34n, 0]]) {
      assert.throws(() => new pof.BigDecimal(...args), /decimal/)
    }
  })

  it('keeps tagged arrays distinct from lists and sparse holes distinct from explicit nulls', () => {
    const pairs = [[0, null], [3, false], [6, 0]]
    const sparse = new pof.SparseArray(10, pairs)
    pairs[0][1] = 'changed'
    pairs.pop()
    assert.deepEqual(sparse.entries, [[0, null], [3, false], [6, 0]])
    assert.ok(Object.isFrozen(sparse.entries) && Object.isFrozen(sparse.entries[0]))
    const elements = [sparse, null, [tagged.char], new Map([['price', tagged.decimal]])]
    const array = new pof.ObjectArray(elements)
    assert.notDeepEqual(pof.encode(array).toBuffer(), pof.encode(elements).toBuffer())
    elements.shift()
    assert.equal(array.values[0], sparse)
    assert.ok(Object.isFrozen(array.values))
    roundTrip(array)
    roundTrip(new pof.SparseArray(0, []))
    roundTrip(new pof.SparseArray(100000, []))
    roundTrip(new pof.ObjectArray([]))
    for (const entries of [[[-1, 0]], [[2, 1]], [[1, 1], [1, 2]], [[1, 0], [0, 1]], [[0]], [[1, undefined]]]) {
      assert.throws(() => new pof.SparseArray(2, entries))
    }
    for (const length of [-1, 1.5, 100001]) assert.throws(() => new pof.SparseArray(length, []))
    for (const items of [null, [undefined], new Array(1), new Array(100001)]) assert.throws(() => new pof.ObjectArray(items))
  })

  it('validates all nested fields before constructing any registered application object', () => {
    let calls = 0
    const create = () => {
      calls++
      return {}
    }
    const context = new PofContext([{ ...accountType, create }])
    const good = new pof.UserType(10002, 2, [])
    const unknown = new pof.UserType(10003, 0, [])
    const array = new pof.ObjectArray([good, new pof.SparseArray(2, [[1, unknown]])])
    assert.throws(() => context.deserialize(pof.encode(array).toBuffer()), /Unregistered/)
    assert.equal(calls, 0)
    const account = new accountType.ctor('Ada', 42n, 'EUR')
    const data = new pof.SparseArray(10, [[9, new pof.ObjectArray([account])]])
    const normal = new PofContext([accountType])
    assert.deepEqual(normal.deserialize(normal.serialize(data)), data)
  })

  it('validates signed intervals and keeps their raw nanoseconds separate from clock fractions', () => {
    for (const value of [
      new pof.YearMonthInterval(0, -11), new pof.YearMonthInterval(-1, 13),
      new pof.DayTimeInterval(-1, 23, 59, 60), new pof.DayTimeInterval(0, -2, 3, 4, 5000000),
      new pof.TimeInterval(0, -1, 2), new pof.TimeInterval(0, 0, -60), new pof.TimeInterval(0, 0, 0, -999999999)
    ]) roundTrip(value)
    for (const args of [[1, -1, 0], [0, 0, 60, 1], [-24, 0, 0], [0, 60, 0], [0, 0, 0, 1e9], ['-1', 0, 0]]) {
      assert.throws(() => new pof.TimeInterval(...args))
    }
    assert.throws(() => new pof.DayTimeInterval(-1, -1, 0, 0))
    assert.throws(() => new pof.DayTimeInterval(2 ** 31, 0, 0, 0))
    assert.throws(() => new pof.YearMonthInterval(0, 12))
    assert.throws(() => new pof.YearMonthInterval(1, 2 ** 31))
  })

  it('charges logical length, nested values, cycles and depth to shared encoding limits', () => {
    assert.throws(() => pof.encode([new pof.SparseArray(100000, [])]), /count/)
    assert.throws(() => pof.encode(new pof.SparseArray(100000, [[5, tagged.objarray]])), /count/)
    const a = []
    a.push(new pof.ObjectArray([new pof.SparseArray(1, [[0, a]])]))
    assert.throws(() => pof.encode(a), /Cyclic/)
    let deep = 0
    for (let i = 0; i < 66; i++) deep = new pof.ObjectArray([deep])
    assert.throws(() => pof.encode(deep), /nesting/)
  })

  it('keeps these value types out of cache keys and JSON', () => {
    const keys = new KeySpace(new PofContext())
    for (const value of Object.values(cases)) {
      assert.throws(() => keys.fromKey(value), /key/)
      assert.throws(() => keys.fromBytes(pof.encode(value).toBuffer()), /key/)
      const map = new Map([[value, 1]])
      if (value instanceof pof.Character) roundTrip(map)
      else assert.throws(() => pof.encode(map), /key/)
      assert.throws(() => new util.JSONSerializer().serialize(value), /POF/)
    }
  })
})
