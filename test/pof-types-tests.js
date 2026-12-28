/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { pof, PofFrame } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { KeySpace } = require('../lib/key-identity')
const { PofSerializer } = require('../lib/pof')
const fixtures = require('./pof/fixtures')
const { v2 } = require('./pof/portable')
const { digest, editFuture } = require('./pof/future')

const future = fixtures('Future', digest)
const types = fixtures('Type', '195ca3c07339596b3ea190c8b3770f186caaa03e48f77439f547a9221565677c')
const limit = 1n << 127n
const longs = BigInt64Array.of(-(1n << 63n), (1n << 63n) - 1n)
const leap = new pof.Date(2000, 2, 29)
const offset = new pof.Time(12, 34, 56, 123456789, { hours: -3, minutes: 30 })
const utc = (h, m, s, ns) => new pof.Time(h, m, s, ns, 'UTC')

function compare (frames, values) {
  const context = new PofContext()
  for (const [name, expected] of Object.entries(values)) {
    const bytes = frames[name]
    assert.deepEqual(pof.encode(expected).toBuffer(), bytes, name)
    assert.deepEqual(pof.decode(new PofFrame(bytes)), expected, name)
    assert.deepEqual(context.deserializeResult(bytes), expected, name)
    assert.deepEqual(context.serialize(context.deserialize(bytes)), bytes, name)
  }
}

describe('Java primitive arrays and exact scalar values', () => {
  it('matches the shared Java roots and preserves every opaque Account v3 suffix', () => {
    compare(future, {
      boolean_array: new pof.BooleanArray([true, false]),
      byte_array: Uint8Array.of(1, 2),
      short_array: Int16Array.of(1, 5),
      int_array: Int32Array.of(1, 5),
      long_array: BigInt64Array.of(4n, 5000000000n),
      float_array: Float32Array.of(1.25, 2.5),
      double_array: Float64Array.of(1.25, 2.5),
      char_array: new pof.CharArray('ab'),
      bigint: new pof.BigInteger(1n << 91n),
      negative_bigint: new pof.BigInteger(-(1n << 112n)),
      zero_bigint: new pof.BigInteger(0n),
      date: new pof.Date(2026, 1, 2),
      timestamp: pof.Timestamp.fromDate(new Date('2026-01-02T03:04:05.123Z')),
      time: utc(3, 4, 5, 0)
    })
    assert.equal(editFuture().length, 33)
    for (const id of ['sparse', 'year_month', 'day_time', 'time_interval']) {
      assert.throws(() => pof.decode(new PofFrame(future[id])), /Unsupported/)
    }
  })

  it('preserves primitive widths, signed limits, UTF-16 units and fractions', () => {
    compare(types, {
      emptyBoolean: new pof.BooleanArray([]),
      shortLimits: Int16Array.of(-32768, -1, 0, 32767),
      longLimits: BigInt64Array.of(longs[0], -1n, 0n, 9007199254740993n, longs[1]),
      floats: Float32Array.of(-0, 0, 2 ** -149, Infinity, NaN),
      doubles: Float64Array.of(-0, 0, Number.MIN_VALUE, -Infinity, NaN),
      chars: new pof.CharArray('\0\x7f\x80\u07ff\u0800\uffff𝄞\ud800'),
      minimum: new pof.BigInteger(-limit),
      maximum: new pof.BigInteger(limit - 1n),
      leap,
      beforeEpoch: new pof.Timestamp(new pof.Date(1969, 12, 31), utc(23, 59, 59, 999999999)),
      oneNano: new pof.Timestamp(leap, utc(0, 0, 0, 1))
    })
  })

  it('matches typed writes for registered properties including nulls, offsets and local time', () => {
    class Fields {}
    const properties = [
      'boolean[]', 'byte[]', 'short[]', 'int[]', 'long[]', 'float[]', 'double[]', 'char[]',
      'BigInteger', 'BigInteger', 'Date', 'Time', 'Timestamp', 'boolean[]', 'BigInteger', 'Date', 'Timestamp'
    ].map((type, index) => ({ index, type, name: 'p' + index, boxed: index === 15 }))
    const registration = { typeId: 10006, version: 0, ctor: Fields, properties }
    const context = new PofContext([registration])
    const record = Object.assign(new Fields(), {
      p0: new pof.BooleanArray([false, true]), p1: Uint8Array.of(255, 0), p2: Int16Array.of(-1, 0),
      p3: Int32Array.of(-1, 0), p4: longs, p5: Float32Array.of(-0, 2 ** -149), p6: Float64Array.of(-Infinity, NaN),
      p7: new pof.CharArray('a\0€𝄞'), p8: new pof.BigInteger(0n), p9: new pof.BigInteger(1n),
      p10: leap, p11: offset, p12: new pof.Timestamp(leap, offset), p13: new pof.BooleanArray([]),
      p14: null, p15: null, p16: new pof.Timestamp(leap, new pof.Time(4, 5, 6))
    })
    assert.deepEqual(context.serialize(record), types.fields)
    assert.deepEqual(context.deserialize(types.fields), record)
    assert.deepEqual(pof.encode(pof.decode(new PofFrame(types.fields))).toBuffer(), types.fields)
    record.p8 = 0n
    assert.throws(() => context.serialize(record), /BigInteger/)
    const wrong = new PofContext([{ ...registration, properties: [...properties.slice(0, 16),
      { ...properties[16], type: 'Date' }] }])
    assert.throws(() => wrong.deserialize(types.fields), /p16/)
  })

  it('owns array slices, preserves NaN payload bits and distinguishes empty arrays from lists', () => {
    const flags = [true]
    const bits = new pof.BooleanArray(flags)
    flags[0] = false
    assert.deepEqual(bits.value, [true])
    const data = Float32Array.of(0, 1, 2, 3)
    const frame = pof.encode(data.subarray(1, 3))
    data.fill(4)
    assert.deepEqual(pof.decode(frame), Float32Array.of(1, 2))
    const raw = Buffer.from('155844017f800001', 'hex')
    const array = new PofContext().deserialize(raw)
    assert.ok(Number.isNaN(array[0]))
    assert.deepEqual(pof.encode(array).toBuffer(), raw)
    const empty = [[], new pof.BooleanArray([]), new pof.CharArray(''), new Uint8Array(), new Int16Array(),
      new Int32Array(), new BigInt64Array(), new Float32Array(), new Float64Array()]
    assert.deepEqual(pof.decode(pof.encode(empty)), empty)
  })

  it('retains three different zone forms, including a zero offset, and leap seconds', () => {
    const zone = { hours: 0, minutes: 0 }
    const times = [new pof.Time(0, 0, 0), utc(0, 0, 0, 0), new pof.Time(0, 0, 0, 0, zone)]
    zone.minutes = 15
    assert.equal(times[2].zone.minutes, 0)
    assert.equal(new Set(times.map(time => pof.encode(time).toBuffer().toString('hex'))).size, 3)
    times.push(utc(23, 59, 60, 0))
    assert.deepEqual(pof.decode(pof.encode(times)), times)
    assert.throws(() => pof.Timestamp.fromDate(new Date(NaN)), RangeError)
    assert.throws(() => new pof.Timestamp(new Date(), offset), TypeError)
  })

  it('rejects lossy conversions, invalid dates, unsupported keys and implicit JSON', () => {
    for (const value of [limit, -limit - 1n, '1', 1]) assert.throws(() => new pof.BigInteger(value))
    assert.throws(() => pof.encode(1n << 91n), /overflow/)
    for (const args of [[1900, 2, 29], [1, 0, 1], [2000, 4, 31], [1, 2.5, 3], [2 ** 31, 1, 1]]) {
      assert.throws(() => new pof.Date(...args))
    }
    for (const args of [[24, 0, 0], [1, 2, 60, 1], [0, 0, 0, -1], [0, 0, 0, 1e9],
      [3, 4, 5, 0, 'Z'], [3, 4, 5, 0, { hours: 24, minutes: 0 }], [3, 4, 5, 0, { hours: 1, minutes: -1 }]]) {
      assert.throws(() => new pof.Time(...args))
    }
    for (const invalid of [[1], new Array(1), [null], 'true']) assert.throws(() => new pof.BooleanArray(invalid))
    assert.throws(() => new pof.CharArray(['a']))
    const keys = new KeySpace(new PofContext())
    for (const value of [leap, offset, new pof.Timestamp(leap, offset), new pof.CharArray('a'), new pof.BooleanArray([true])]) {
      assert.throws(() => keys.fromKey(value), /key/)
      assert.throws(() => JSON.stringify(value), /POF/)
    }
    for (const value of [longs, new Int16Array(), new Float32Array(), new Float64Array()]) {
      assert.throws(() => keys.fromKey(value), /key/)
    }
    const big = new pof.BigInteger(1n)
    assert.notEqual(keys.fromKey(big), keys.fromKey(1n))
    assert.throws(() => JSON.stringify(big), /POF/)
    assert.deepEqual(pof.decode(pof.encode(new Map([[big, 1]]))), new Map([[big, 1]]))
  })

  it('validates unread fields against the whole record budget before invoking a factory', () => {
    const wire = new PofSerializer({ maxElements: 5 })
    // Four indexed properties plus two elements in the unread long array.
    assert.throws(() => wire.deserialize(future.suffix_long_array), /count/)
    const full = new PofSerializer().deserialize(future.suffix_long_array)
    assert.throws(() => wire.serialize(full), /count/)
    let calls = 0
    const context = new PofContext([{ ...v2, create () { calls++ } }])
    for (const suffix of ['58420204ff', '584401000000', '4f00021e', '510000000003', '59020064006440']) {
      const bytes = Buffer.from('15929c0103004e0341646101422a024e0345555203' + suffix + '40', 'hex')
      assert.throws(() => context.deserialize(bytes))
    }
    assert.equal(calls, 0)
  })

  it('bounds shared budgets and rejects malformed array, time, int128 and sparse data', () => {
    for (const data of Object.values(types)) {
      for (let n = 0; n < data.length; n++) assert.throws(() => new PofFrame(data.subarray(0, n)))
    }
    for (const hex of [
      '584a0102', '584001808004', '5842018000', '58440100', '584d01c080', '584d01eda07f', '584d01f09d849e',
      '438000', '43' + '80'.repeat(18) + '04', '4f00021e', '511800000000', '51000000a80f01', '510000000003',
      '5100000000021800', '5100000000020040', '50000c', '5200414000', '540140000000',
      '594040', '5901016440', '59020064006440', '59020164006440', '590041'
    ]) assert.throws(() => new PofFrame(Buffer.from('15' + hex, 'hex')), undefined, hex)
    const wire = new PofSerializer({ maxElements: 1 })
    for (const bytes of [future.sparse, future.short_array, future.char_array, future.double_array, future.boolean_array]) {
      assert.throws(() => wire.deserialize(bytes), /count/)
    }
    assert.throws(() => pof.encode([new Int16Array(100000)]), /count/)
    assert.throws(() => new pof.BooleanArray(new Array(100001)))
    assert.throws(() => new pof.CharArray('a'.repeat(100001)))
  })
})
