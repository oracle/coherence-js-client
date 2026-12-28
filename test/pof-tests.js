/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { PofSerializer } = require('../lib/pof')

const bytes = hex => Buffer.from(hex, 'hex')
const integer = value => ({ type: 'Integer', value })
const long = value => ({ type: 'Long', value })
const list = (...value) => ({ type: 'List', value })
const record = fields => ({ type: 'UserType', typeId: 21, version: 0, fields })
const codec = new PofSerializer()

describe('Native POF wire codec', () => {
  it('separates raw roots, gRPC frames and explicitly typed values', () => {
    for (const [node, hex] of [
      [{ type: 'null' }, '64'],
      [{ type: 'Boolean', value: false }, '4a00'],
      [{ type: 'Boolean', value: true }, '4a01'],
      [integer(0), '4100'],
      [integer(1), '4101'],
      [long(1n), '4201'],
      [integer(-65), '41c001'],
      [{ type: 'String', value: '' }, '4e00'],
      [{ type: 'String', value: 'a\u0000🌍' }, '4e066100f09f8c8d'],
      [{ type: 'byte[]', value: bytes('0001') }, '584b020001'],
      [{ type: 'Binary', value: bytes('0001') }, '4c020001'],
      [{ type: 'int[]', value: [-1, 0, 64] }, '58410340008001']
    ]) {
      const framed = Buffer.concat([bytes('15'), bytes(hex)])
      assert.deepEqual(codec.serializeRaw(node), bytes(hex))
      assert.deepEqual(codec.serialize(node), framed)
      assert.deepEqual(codec.deserializeRaw(bytes(hex)), node)
      assert.deepEqual(codec.deserialize(framed, node.type), node)
    }
  })

  it('accepts an external marker followed by user type 21 but rejects a double-framed Integer', () => {
    const max = record([[0, { type: 'Boolean', value: false }],
      [1, { type: 'UserType', typeId: 52, version: 0, fields: [] }]])
    const frame = bytes('151500004a000134004040')
    assert.deepEqual(codec.serialize(max), frame)
    assert.deepEqual(codec.deserialize(frame), max)
    assert.throws(() => codec.deserialize(bytes('15154101'), 'Integer'), /framing/)
    assert.throws(() => codec.deserialize(bytes('15154101')))
    assert.throws(() => codec.deserialize(bytes('4101')), /framing/)
    assert.throws(() => codec.deserialize(bytes('15410100')), /Trailing/)
    assert.throws(() => codec.deserialize(bytes('154201'), 'Integer'), /root type/)
  })

  it('round-trips packed signed integers at each width boundary', () => {
    for (const [type, width] of [['Short', 16], ['Integer', 32], ['Long', 64], ['BigInteger', 128]]) {
      const value = n => ({ type, value: width >= 64 ? n : Number(n) })
      const limit = 1n << BigInt(width - 1)
      const cases = [-limit, -65n, -64n, -1n, 0n, 1n, 63n, 64n, limit - 1n]
      for (let n = 64n; n < limit; n <<= 7n) cases.push(n - 1n, n, -n, -n - 1n)
      for (const n of cases) {
        const node = value(n)
        assert.deepEqual(codec.deserialize(codec.serialize(node)), node)
      }
      for (const n of [-limit - 1n, limit]) assert.throws(() => codec.serialize(value(n)), /overflow/)
    }
    assert.throws(() => codec.serialize(long(Number.MAX_SAFE_INTEGER + 1)), /bigint/)
    assert.throws(() => codec.serialize(integer(0.5)), /integer/)
    assert.throws(() => codec.serialize({ type: 'Float', value: 0.1 }), /precision/)
    for (const type of ['Float', 'Double']) {
      for (const value of [-0, 1.5, -2.25]) {
        const node = { type, value }
        assert.deepEqual(codec.deserialize(codec.serialize(node)), node)
      }
    }
  })

  it('keeps compact constants distinct from full-width roots', () => {
    for (const value of [false, true, '', [], Infinity, -Infinity, Number.NaN, -1, 0, 1, 22]) {
      const node = { type: 'Compact', value }
      const raw = codec.serializeRaw(node)
      assert.equal(raw.length, 1)
      assert.deepEqual(codec.deserializeRaw(raw), node)
    }
    assert.throws(() => codec.serialize({ type: 'Compact', value: 23 }))
  })

  it('preserves UTF-8 including an initial BOM, and rejects invalid Unicode', () => {
    const node = { type: 'String', value: '\ufeff' + '🌍'.repeat(300) }
    assert.deepEqual(codec.deserialize(codec.serialize(node)), node)
    assert.throws(() => codec.serialize({ type: 'String', value: '\ud800' }))
    assert.throws(() => codec.deserializeRaw(bytes('4e02c080')))
  })

  it('keeps binary results independent of the input and respects sliced buffers', () => {
    const slice = bytes('ff154c020001ff').subarray(1, 6)
    const decoded = codec.deserialize(slice)
    slice.fill(0)
    assert.deepEqual(decoded, { type: 'Binary', value: bytes('0001') })
  })

  it('rejects unsupported, malformed, overlong and overflowing representations', () => {
    for (const hex of ['4a02', '418000', '418080808010', '42ffffffffffffffffff02',
      '4e40', '5540', '5b40', '584201', '43', '5f', '15000164006440']) {
      assert.throws(() => codec.deserializeRaw(bytes(hex)), hex)
    }
    assert.throws(() => codec.serialize(record([[1, integer(0)], [1, integer(1)]])))
    assert.throws(() => codec.serialize(record([[-1, integer(0)]])))
    assert.throws(() => codec.serialize({ type: 'Decimal', value: '1.0' }), /Unsupported/)
    assert.throws(() => codec.serialize(new Date()), /Unsupported/)
  })

  it('rejects every truncated prefix of a nested frame', () => {
    const root = record([[0, list(integer(-65), long(9007199254740993n))],
      [4, { type: 'Map', value: [[integer(2), { type: 'String', value: 'ABC' }]] }]])
    const frame = codec.serialize(root)
    assert.deepEqual(codec.deserialize(frame), root)
    for (let n = 0; n < frame.length; n++) {
      assert.throws(() => codec.deserialize(frame.subarray(0, n)), /Truncated/)
    }
  })

  it('enforces byte, depth and cumulative element limits on both paths', () => {
    const node = list(list(integer(1), integer(2)))
    const frame = codec.serialize(node)
    const exact = { maxBytes: frame.length, maxElements: 3, maxDepth: 2 }
    const bounded = new PofSerializer(exact)
    assert.deepEqual(bounded.deserialize(bounded.serialize(node)), node)
    for (const key of Object.keys(exact)) {
      const low = new PofSerializer({ ...exact, [key]: exact[key] - 1 })
      assert.throws(() => low.serialize(node), RangeError)
      assert.throws(() => low.deserialize(frame), RangeError)
    }
    for (const hex of ['55bfffffff0f', '5bbfffffff0f', '4ebfffffff0f', '5841bfffffff0f']) {
      assert.throws(() => codec.deserializeRaw(bytes(hex)), RangeError)
    }
    const cycle = list()
    cycle.value.push(cycle)
    assert.throws(() => codec.serialize(cycle), /nesting/)
    assert.throws(() => new PofSerializer({ maxBytes: Infinity }), RangeError)
    assert.throws(() => new PofSerializer({ maxDepth: 10000 }), RangeError)
  })
})
