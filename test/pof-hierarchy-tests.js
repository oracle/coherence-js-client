/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { pof } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer, defaultPofLimits } = require('../lib/pof')
const fixtures = require('./pof/fixtures')
const { frames, employee, oldTypes, currentTypes, OldEmployee, Person, Employee, edits } = require('./pof/hierarchy')

const old = new PofContext(oldTypes)
const current = new PofContext(currentTypes)
const versions = value => [10110, 10105, 10101].map(id => pof.dataVersion(value, id))
const wire = new PofSerializer()
const record = (typeId, fields, version = 0) => ({ type: 'UserType', typeId, fields, version })

describe('Java PortableTypeSerializer hierarchies', () => {
  it('matches all seven hierarchy frames and retains independent versions in type ID order', () => {
    fixtures.checkFrames(frames, {
      base: current.serialize(Object.assign(new Person(), { name: null, active: false })),
      old: old.serialize(new OldEmployee('Ada', 1n)),
      new: current.serialize(employee()),
      defaults: current.serialize(Object.assign(new Employee(), { name: null, active: false, city: null, balance: 0n, bonus: null })),
      ...edits()
    })
    assert.deepEqual(current.deserializeResult(frames.new), employee())
    assert.deepEqual(versions(employee()), [0, 0, 0])
    const prior = old.deserialize(frames.new)
    assert.deepEqual(prior, new OldEmployee('Ada', 42n))
    assert.equal(pof.dataVersion(prior), 5)
    assert.deepEqual(versions(prior), [3, 1, 5])
    assert.deepEqual(versions(current.deserialize(frames.old)), [1, 0, 2])
    const edited = pof.withChanges(prior, { balance: 43n })
    assert.deepEqual(versions(edited), versions(prior))
    assert.deepEqual(old.serialize(prior), frames.new)
    assert.deepEqual(current.deserialize(old.serialize(edited)), Object.assign(employee(), { balance: 43n }))
    assert.throws(() => pof.withChanges(prior, { city: 'Paris' }), /Unknown portable/)
    assert.throws(() => pof.withChanges(employee(), {}), /decoded/)
    assert.throws(() => old.serialize(pof.withChanges(prior, { balance: 1 })), /Expected POF Long/)
    assert.throws(() => new PofContext(oldTypes).serialize(prior), /Incompatible/)
    assert.throws(() => new PofContext([{ ...oldTypes[1], portable: false }]).serialize(prior), /Incompatible/)
  })

  it('keeps unknown levels and nested future fields opaque across immutable edits', () => {
    const context = new PofContext([...oldTypes, { typeId: 12000, version: 7, ctor: class Future {},
      properties: [], create: () => assert.fail('unexpected factory') }])
    const opaque = record(12000, [], 7)
    const input = wire.deserialize(frames.new)
    input.fields[0][1].fields.push([4, opaque])
    input.fields[1][1].fields.push([1, { type: 'List', value: [opaque] }])
    input.fields[2][1].fields.push([6, opaque])
    input.fields.push([13000, record(13000, [])])
    const bytes = wire.serialize(input)
    const value = context.deserialize(bytes)
    bytes.fill(0)
    const edited = pof.withChanges(value, { balance: 0n })
    input.fields[0][1].fields[0][1].value = 0n
    assert.deepEqual(context.serialize(edited), wire.serialize(input))
    assert.deepEqual(context.deserialize(context.serialize([edited, value])), [edited, value])
  })

  it('defaults omitted levels and decodes nested registered portable objects', () => {
    class Envelope {}
    const context = new PofContext([...currentTypes, { typeId: 11000, version: 0, ctor: Envelope, portable: true,
      properties: [{ index: 0, name: 'child', type: 10101 }] }])
    const input = current.deserialize(frames.old)
    assert.deepEqual(input, Object.assign(new Employee(), { name: 'Ada', active: false, city: null, balance: 1n, bonus: null }))
    const value = Object.assign(new Envelope(), { child: employee() })
    assert.deepEqual(context.deserialize(context.serialize(value)), value)
    value.child = null
    assert.deepEqual(context.deserialize(context.serialize(value)), value)
    value.child = new Person()
    assert.throws(() => context.serialize(value), /Expected nested/)
  })

  it('rejects invalid hierarchy registrations and unrelated registered levels', () => {
    const [base, leaf] = oldTypes
    assert.throws(() => new PofContext([leaf, base]), /base class/)
    assert.throws(() => new PofContext([{ ...base, portable: false }, leaf]), /base class/)
    assert.throws(() => new PofContext([base, { ...leaf, properties: base.properties }]), /shadow/)
    assert.throws(() => new PofContext([{ ...base, typeId: 0x7fffffff }]), /level ID/)
    assert.throws(() => new PofContext([{ ...base, evolvable: false }]), /evolvable/)
    assert.throws(() => new PofContext([{ ...base, portable: 1 }]), /registration/)
    const unrelated = new PofContext([base, leaf, { typeId: 10105, version: 1, ctor: class Other {}, properties: [] }])
    assert.throws(() => unrelated.deserialize(frames.new), /Unexpected registered/)
    const shared = new OldEmployee('one', 1n)
    const reusing = new PofContext([base, { ...leaf, create: () => shared }])
    reusing.deserialize(frames.new)
    assert.throws(() => reusing.deserialize(frames.old), /reused/)
  })

  it('validates every level before construction and rejects missing or malformed records', () => {
    let created = 0
    const context = new PofContext([oldTypes[0], { ...oldTypes[1], create: data => {
      created++
      return oldTypes[1].create(data)
    } }])
    const leaf = record(10101, [])
    for (const bad of [
      record(10101, [[10101, leaf]], 1), record(10101, []),
      record(10101, [[10110, record(10110, [])]]), record(10101, [[0, record(0, [])], [10101, leaf]]),
      record(10101, [[10101, { type: 'null' }]]), record(10101, [[10101, record(10110, [])]]),
      record(10101, [[10101, record(10101, [[0, { type: 'String', value: 'bad' }]])]])
    ]) assert.throws(() => context.deserialize(wire.serialize({ type: 'List', value: [wire.deserialize(frames.old), bad] })))
    for (let end = 1; end < frames.new.length; end++) assert.throws(() => context.deserialize(frames.new.subarray(0, end)))
    for (const replacement of ['5e01', '5f00', '428000', '640064']) {
      const bytes = Buffer.from(frames.new.toString('hex').replace('4e064c6f6e646f6e', replacement), 'hex')
      assert.throws(() => context.deserialize(bytes))
    }
    assert.equal(created, 0)
  })

  it('charges all portable levels and opaque properties against a single wire budget', () => {
    const { maxElements, maxDepth, maxBytes } = defaultPofLimits
    function check (node, error) {
      const frame = wire.serialize(record(10101, [
        [10101, record(10101, [[0, { type: 'Long', value: 1n }]], 2)],
        [10105, record(10105, [[0, node]])],
        [10110, record(10110, [[0, { type: 'null' }]], 1)]
      ]))
      const value = old.deserialize(frame)
      assert.deepEqual(old.serialize(value), frame)
      assert.throws(() => old.serialize([value]), error)
      assert.throws(() => old.deserialize(Buffer.concat([Buffer.of(0x15, 0x55, 1), frame.subarray(1)])), error)
    }
    check({ type: 'int[]', value: new Array(maxElements - 6).fill(1) }, /element count/)
    let tail = { type: 'null' }
    for (let i = 2; i < maxDepth; ++i) tail = { type: 'List', value: [tail] }
    check(tail, /nesting limit/)
    const head = wire.deserialize(frames.new)
    const binary = { type: 'Binary', value: Buffer.alloc(1 << 21) }
    head.fields[1][1].fields.push([4, binary])
    binary.value = Buffer.alloc(binary.value.length + maxBytes - wire.serialize(head).length)
    const full = old.deserialize(wire.serialize(head))
    assert.throws(() => old.serialize(pof.withChanges(full, { name: 'Grace' })), /byte limit/)
  })
})
