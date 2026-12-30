/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { pof, PofFrame, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer, defaultPofLimits } = require('../lib/pof')
const { KeySpace } = require('../lib/key-identity')
const { frames, binding, versioned, editOpaque } = require('./pof/opaque')
const bytes = hex => Buffer.from(hex, 'hex')
const wire = new PofSerializer()
const old = new PofContext([binding])
const wrap = value => Buffer.concat([bytes('159d9c0101004e016103'), value.subarray(1), bytes('40')])

describe('Opaque POF future fields', () => {
  it('retains all ten Java frames and edited records without materializing unread fields', () => {
    assert.equal(editOpaque().length, 10)
    assert.equal(editOpaque(true).length, 10)
    for (const [name, data] of Object.entries(frames)) {
      assert.throws(() => old.deserialize(data), /Unknown POF property/, name)
      for (let end = 0; end < data.length; end++) {
        assert.throws(() => new PofFrame(data.subarray(0, end)), name + ':' + end)
      }
    }
  })

  const opaque = [
    '15463fff0000000000000000000000000000',
    '1556460100000000000000000000000000000000',
    '155647010102', '155648010102', '155649010102',
    '15569c9c010100004e014140', '15589c9c01010140', '155a9c9c010240',
    '15569c9c0100', '155d9c9c014900'
  ]

  it('owns opaque bytes, preserves empty headers and keeps new forms out of typed APIs', () => {
    const keys = new KeySpace(new PofContext())
    for (const hex of opaque) {
      const data = bytes(hex)
      const input = Buffer.from(data)
      const node = wire.deserialize(input)
      input.fill(0)
      assert.deepEqual(wire.serialize(node), data)
      assert.deepEqual(new PofFrame(data).toBuffer(), data)
      assert.throws(() => pof.decode(new PofFrame(data)), /Unsupported POF application type/)
      assert.throws(() => old.deserialize(data), /Unsupported POF application type/)
      assert.throws(() => keys.fromBytes(data), /Unsupported POF application type/)
      assert.throws(() => keys.fromKey(new PofFrame(data)))
      assert.throws(() => new util.JSONSerializer().serialize(new PofFrame(data)), /POF/)
      assert.deepEqual(old.serialize(old.deserialize(wrap(data))), wrap(data))
      for (let end = 0; end < data.length; end++) assert.throws(() => new PofFrame(data.subarray(0, end)))
    }
    for (const type of ['Decimal128', 'RawQuad', 10012]) {
      assert.throws(() => new pof.UniformCollection(type, []))
    }
  })

  it('rejects malformed opaque declarations and payloads, including unread suffixes', () => {
    for (const hex of [
      '15569c9c01014040', '15569c9c0101000061006240',
      '15569c9c010100005f0140', '15569c9c010100005e0100004040',
      '15569c9c010100ffffffff0f6140', '15569c9c01020040', '15569c9c0101004040',
      '155d9c9c014102004001004002', '1556470101a101', '155a9c9c010202004040',
      '15564601ffffffffffffffffffffffffffffff', '15560000', '15565f00', '15566400'
    ]) {
      const data = bytes(hex)
      assert.throws(() => new PofFrame(data), hex)
      assert.throws(() => old.deserialize(wrap(data)), hex)
    }
    // A valid opaque key does not make an invalid value declaration acceptable.
    assert.throws(() => new PofFrame(bytes('155d9c9c016400')))
  })

  it('revalidates opaque nodes and charges shared element, byte and depth limits on edits', () => {
    const data = frames['uniform-record']
    const node = wire.deserialize(data)
    const limited = new PofSerializer({ maxElements: 6, maxDepth: 3, maxBytes: data.length })
    assert.deepEqual(limited.serialize(limited.deserialize(data)), data)
    for (const limits of [{ maxElements: 5 }, { maxDepth: 2 }, { maxBytes: data.length - 1 }]) {
      const codec = new PofSerializer(limits)
      assert.throws(() => codec.deserialize(data))
      assert.throws(() => codec.serialize(node))
    }
    const root = new PofFrame(data).property(3).toBuffer()
    const raw = wire.deserialize(root)
    assert.throws(() => wire.serialize({ ...raw, payload: raw.payload.subarray(0, -1) }))
    assert.throws(() => wire.serialize({ type: 'Opaque', tag: -37, payload: Buffer.alloc(0) }))

    const count = wire.serializeRaw({ type: 'Integer', value: defaultPofLimits.maxElements - 3 }).subarray(1)
    const full = Buffer.concat([bytes('159d9c0101004e0161035a9c9c01'), count, bytes('0000004e0162404040')])
    const context = new PofContext([{ ...binding, properties: [...binding.properties,
      { index: 1, name: 'balance', type: 'Long' }] }])
    const value = context.deserialize(full)
    assert.deepEqual(context.serialize(value), full)
    value.balance = 1n
    assert.throws(() => context.serialize(value), /element count/)
    assert.throws(() => new PofFrame(full).withProperty(pof.encode(1n), 1), /element count/)
    const atDepth = bytes('15569c9c01010000' + '5501'.repeat(defaultPofLimits.maxDepth - 2) + '6140')
    assert.deepEqual(new PofFrame(atDepth).toBuffer(), atDepth)
    const nested = bytes('15569c9c01010000' + '5501'.repeat(defaultPofLimits.maxDepth - 1) + '6140')
    assert.throws(() => new PofFrame(nested), /nesting limit/)
  })

  it('retains RawQuad bits and refuses new opaque forms in reference graphs', () => {
    const quad = Buffer.concat([bytes('1546'), Buffer.alloc(16, 0xff)])
    assert.deepEqual(wire.serialize(wire.deserialize(quad)), quad)
    for (const hex of opaque) {
      const data = bytes(hex)
      const graph = Buffer.concat([bytes('155e019c9c010000'), data.subarray(1), bytes('40')])
      assert.throws(() => new PofFrame(graph), /Unsupported|unsupported/)
    }
    const node = wire.deserialize(versioned(frames.quad))
    assert.throws(() => wire.serializeGraph(node), /unsupported in graphs/)
  })
})
