/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { pof, PofFrame, util, Extractors, Filters } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { KeySpace } = require('../lib/key-identity')
const fixtures = require('./pof/fixtures')
const hex = value => pof.encode(value).toBuffer().toString('hex')
const frame = data => new PofFrame(Buffer.from(data, 'hex'))

describe('Public POF values', () => {
  it('distinguishes boxed widths, binary, arrays and compact forms', () => {
    for (const [value, expected] of [
      [new pof.Int16(1), '154001'], [1, '154101'], [1n, '154201'], [true, '154a01'],
      [new pof.Float32(1), '15443f800000'], [new pof.Float64(1), '15453ff0000000000000'],
      [new pof.Octet(255), '154bff'], [Buffer.of(255), '154c01ff'], [Uint8Array.of(255), '15584b01ff'],
      [Int32Array.of(0, 1), '155841020001'], [new pof.Compact(1), '156a'],
      [new pof.Compact(''), '1562'], [new pof.Compact([]), '1563'], [new pof.Compact(false), '1560']
    ]) {
      assert.equal(hex(value), expected)
      assert.deepEqual(pof.decode(frame(expected)), value)
    }
    assert.equal(new pof.Float32(0.1).value, Math.fround(0.1))
    const values = [new pof.Int16(-32768), new pof.Int16(32767), new pof.Octet(0),
      -(1n << 63n), (1n << 63n) - 1n, -2147483648, 2147483647, -0, 1.25,
      new pof.Compact(true), new pof.Compact(-1), new pof.Compact(22)]
    for (const x of [Number.NaN, Infinity, -Infinity]) values.push(new pof.Compact(x))
    for (const x of [-0, 0, 1.25, Number.NaN, Infinity, -Infinity]) values.push(new pof.Float32(x))
    assert.deepEqual(pof.decode(pof.encode(values)), values)
  })

  it('keeps records unbound and validates nested lists and maps before use', () => {
    const key = new pof.UserType(10001, 0, [[0, 'west'], [1, 9007199254740993n]])
    const labels = new Map([[1, 'int'], [1n, 'long'], [new pof.Float64(1), 'double'], [new pof.Float64(-0), 'negative']])
    const value = [key, new Map([['labels', labels]]), [null, new pof.Float32(0.1)]]
    const encoded = pof.encode(value)
    assert.deepEqual(pof.decode(encoded), value)
    assert.deepEqual(pof.encode(pof.decode(encoded)).toBuffer(), encoded.toBuffer())
    const context = new PofContext()
    assert.throws(() => context.serialize(value), /Unregistered/)
    assert.throws(() => context.deserialize(encoded.toBuffer()), /Unregistered/)
    assert.throws(() => pof.decode(encoded.toBuffer()), /PofFrame/)
    assert.throws(() => new util.JSONSerializer().serialize(value), /POF/)
    assert.throws(() => context.serialize(new Map([[new pof.Int16(0), 1], [new pof.Int16(0), 2]])), /Duplicate/)
    assert.throws(() => context.deserialize(Buffer.from('155b02410164410164', 'hex')), /Duplicate/)
    assert.throws(() => context.serialize(new Map([[[1], 2]])), /scalar/)
    const cycle = new Map()
    cycle.set('self', [cycle])
    assert.throws(() => context.serialize(cycle), /Cyclic/)
    assert.throws(() => pof.encode(new Int32Array(100001)), /count/)
  })

  it('preserves registered collection subclasses and rejects reserved constructors', () => {
    class LabelledMap extends Map {
      label = 'named'
    }
    const binding = { typeId: 10001, version: 0, ctor: LabelledMap, properties: [{ index: 0, name: 'label', type: 'String' }] }
    const context = new PofContext([binding])
    const data = context.serialize(new LabelledMap())
    assert.deepEqual(pof.decode(new PofFrame(data)), new pof.UserType(10001, 0, [[0, 'named']]))
    assert.ok(context.deserialize(data) instanceof LabelledMap)
    for (const ctor of [pof.Int16, pof.UserType, Map, Int32Array, Array]) {
      assert.throws(() => new PofContext([{ ...binding, ctor }]), /registration/)
    }
  })

  it('preserves key widths and nested filter operands without accepting ambiguous keys', () => {
    const serializer = new PofContext()
    const keys = new KeySpace(serializer)
    const values = [1, 1n, true, new pof.Int16(1), new pof.Float32(1), new pof.Float64(1), new pof.Octet(1)]
    const ids = new Set(values.map(value => keys.fromKey(value)))
    assert.equal(ids.size, values.length)
    for (const id of ids) assert.equal(keys.fromBytes(keys.bytes(id)), id)
    assert.equal(serializer.serializeControl('filter', Filters.equal(Extractors.identity(), new pof.Int16(1)))
      .toString('hex'), '158401000034004001400140')
    for (const key of [new pof.Compact(1), Int32Array.of(1), [1], new Map(), new pof.UserType(10001, 0, [])]) {
      assert.throws(() => keys.fromKey(key), /key/)
      assert.throws(() => serializer.serializeControl('filter', Filters.always().forKeys(new Set([key]))), /key/)
    }
  })

  it('rejects overflow, coercion, invalid indexed fields and unsupported shapes', () => {
    for (const value of [true, '1', 1.25, 32768, -32769]) assert.throws(() => new pof.Int16(value))
    for (const value of [-1, 256, 0.5, '255']) assert.throws(() => new pof.Octet(value))
    for (const value of [1e50, '1']) assert.throws(() => new pof.Float32(value))
    assert.throws(() => new pof.Float64(1n))
    for (const value of [-2, 23, 0.5, [1]]) assert.throws(() => new pof.Compact(value))
    for (const fields of [new Array(1), [[0x7fffffff, 2]], [[-1, 2]], [[0, 1], [0, 2]], [[2, 1], [1, 2]]]) {
      assert.throws(() => new pof.UserType(10001, 0, fields))
    }
    assert.throws(() => new pof.UserType(61, 0, []))
    assert.throws(() => pof.encode({ type: 'Integer', value: 1 }), /Unregistered/)
    assert.throws(() => frame('154b'), /Truncated/)
    assert.throws(() => frame('15939c0100bfffffff0f6440'), /property index/)
    const last = new pof.UserType(10003, 0, [[0x7ffffffe, null]])
    assert.deepEqual(pof.decode(pof.encode(last)), last)
  })

  it('preserves all 302 supplemental Java frames independently of typed decoding', () => {
    const suites = {
      Recorder: '37556e510f673ee81c42695c5056835150dc5934385ffaa136eecb1aae4c8b08',
      Hierarchy: require('./pof/hierarchy').digest,
      Association: 'ac3b14031d1cb06c20115400c3b2a5022bb40a2d9ec9b123bf081e76d85b0e33',
      Uniform: require('./pof/uniform').digest,
      Future: require('./pof/future').digest,
      Type: '195ca3c07339596b3ea190c8b3770f186caaa03e48f77439f547a9221565677c',
      Control: '5c47e24004e43becf5e939018888e98d4de5cf07ca5077c0f5da436244115be9',
      KeyIdentity: '015784ca6c36a8c14d99c155240dd6a758c7460c83ae6c073dcdad87826df6e2',
      Between: '03491fa8297185ef6d7e82e9dc0580a99ed07f9422d5e22a7496d7829fec38aa',
      Comparator: 'b00aa56fcce63b75860096316f7f9f6f4e5d8ef03887ddc7a6defc3d0b304bb5',
      Path: 'd37ce5bfa4bd81815dfcf21ca850b33d8d6a5d35e8abcabd1f49aabcce590b09',
      Query: 'ec1006fe5dc1425f7457ea040085799e07d99cdbef852485fd765926b442f746',
      Aggregation: '18ee6426fb639e2e6d655b04ee82907fbf5991b4e2e76a1f4dce65d63831f357',
      Processor: 'c6344fe1c1ab04111f74588a5f8d3a8fbe1a7762b9556cb03eeeeb6ec16abbe9',
      Vector: 'dfa95c1005fe58f8231c5270a18ce2eb7ec19a5fd7d9d8dafd49005165baea5b'
    }
    let total = 0
    for (const [name, digest] of Object.entries(suites)) {
      for (const [id, bytes] of Object.entries(fixtures(name, digest))) {
        assert.deepEqual(new PofFrame(bytes).toBuffer(), bytes, name + '/' + id)
        total++
      }
    }
    assert.equal(total, 302)
  })

  it('accepts one BMP character and bounds arrays and decimal roots without materializing them', () => {
    for (const code of [0, 127, 128, 0x7ff, 0x800, 0x20ac, 0xffff]) {
      const char = Buffer.from(String.fromCodePoint(code)).toString('hex')
      const data = '1557024d' + char + '64'
      assert.equal(frame(data).toBuffer().toString('hex'), data)
    }
    const mixed = '15939c010000570355014d614dc2a347a2130240'
    assert.equal(frame(mixed).toBuffer().toString('hex'), mixed)
    for (const root of ['4d', '4d80', '4dc080', '4dc2', '4dc241', '4de08080', '4deda080', '4de282',
      '4df09f8c8d', '4700', '48800000', '49008000', '49' + 'ff'.repeat(19) + '0100',
      '57', '5740', '57016464', '570264', '57014dff', '570150', '57014700', '5701'.repeat(65) + '64']) {
      assert.throws(() => frame('15' + root), undefined, root)
    }
    for (const root of ['5700', '4d61', '47a21302']) {
      assert.equal(hex(pof.decode(frame('15' + root))), '15' + root)
    }
  })
})
