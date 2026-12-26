/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')
const { KeySpace } = require('../lib/key-identity')
const { PofKeyMap } = require('../lib/pof-key-map')
const { Account } = require('./pof/account')
const { CompositeKey, keyType, AccountV1, v1, v2 } = require('./pof/portable')

describe('Portable object compatibility', () => {
  const old = new PofContext([v1])
  const current = new PofContext([v2])
  const wire = new PofSerializer()
  const bytes = hex => Buffer.from(hex, 'hex')
  const first = bytes('15929c0101004e0341646101422a40')
  const second = bytes('15929c0102004e0341646101422a024e0345555240')
  const edited = bytes('15929c0102004e0341646101422b024e0345555240')

  it('defaults an absent field and retains the future currency and data version across a v1 edit', () => {
    assert.deepEqual(old.serialize(new AccountV1('Ada', 42n)), first)
    assert.deepEqual(current.deserialize(first), new Account('Ada', 42n, null))
    const input = Buffer.from(second)
    const item = old.deserialize(input)
    input.fill(0)
    assert.deepEqual(item, new AccountV1('Ada', 42n))
    item.balance++
    assert.deepEqual(old.serialize(item), edited)
    assert.deepEqual(new PofContext([v1]).serialize(item), edited)
    assert.deepEqual(current.deserialize(edited), new Account('Ada', 43n, 'EUR'))
    assert.deepEqual(current.serialize(current.deserialize(edited)), edited)
    assert.throws(() => new PofContext([{ ...v1, evolvable: false }]).serialize(item), /Incompatible/)
  })

  it('keeps future wire fields opaque, even when the newer version omits its defaults', () => {
    const node = wire.deserialize(second)
    node.fields.pop()
    const absent = wire.serialize(node)
    assert.deepEqual(old.serialize(old.deserialize(absent)), absent)
    const future = { type: 'UserType', typeId: 12345, version: 7, fields: [[3, { type: 'Binary', value: bytes('ffaa') }]] }
    node.fields.push([9, future])
    const input = wire.serialize(node)
    const value = old.deserialize(input)
    input.fill(0)
    assert.deepEqual(old.serialize(value), wire.serialize(node))
    assert.throws(() => old.deserialize(wire.serialize(future)), /Unregistered/)
    assert.throws(() => old.deserialize(wire.serialize({ ...node, version: 1 })), /Unknown POF property/)
  })

  it('writes the first indexed default explicitly, omits later defaults and retains empty strings', () => {
    assert.equal(current.serialize(new Account(null, 0n, '')).toString('hex'), '15929c01020064024e0040')
    const binding = { ...v1, typeId: 10003, version: 0, properties: [
      { index: 3, name: 'first', type: 'Long' }, { index: 7, name: 'second', type: 'Long' }
    ] }
    const context = new PofContext([binding])
    const item = Object.assign(new AccountV1(), { first: 1n, second: 1n })
    assert.equal(context.serialize(item).toString('hex'), '15939c0100034201076a40')
    for (const x of [null, 0, undefined]) assert.throws(() => old.serialize(new AccountV1('Ada', x)), /POF/)
  })

  it('handles nested evolvable values, explicit null and absent children and rejects cycles', () => {
    class Pair {
      constructor (left, right) {
        this.left = left
        this.right = right
      }
    }
    const pair = { typeId: 10004, version: 0, ctor: Pair, properties: [
      { index: 0, name: 'left', type: v1.typeId }, { index: 1, name: 'right', type: 10004 }
    ] }
    const context = new PofContext([pair, v1])
    const reader = new PofContext([v2, pair])
    const bothNull = context.serialize(new Pair(null, null))
    // Java PortableObjectSerializer with writeObject at indexes 0 and 1.
    assert.deepEqual(bothNull, bytes('15949c01000064016440'))
    assert.deepEqual(context.deserialize(bothNull), new Pair(null, null))
    const absent = wire.serialize({ type: 'UserType', typeId: pair.typeId, version: 0, fields: [] })
    assert.deepEqual(context.deserialize(absent), new Pair(null, null))
    const child = new Pair(null, new Pair(null, null))
    const nested = bytes('15949c0100006401949c0100006401644040')
    assert.deepEqual(context.serialize(child), nested)
    assert.deepEqual(context.deserialize(nested), child)
    const item = new Pair(old.deserialize(second), new Pair(null, null))
    assert.deepEqual(reader.deserialize(context.serialize(item)).left, new Account('Ada', 42n, 'EUR'))
    item.right = item
    assert.throws(() => context.serialize(item), /Cyclic/)
    item.right = new AccountV1('Bob', 0n)
    assert.throws(() => context.serialize(item), /nested/)
    assert.throws(() => new PofContext([pair]), /Unregistered nested/)
    let deep = null
    for (let i = 0; i < 70; i++) deep = new Pair(null, deep)
    assert.throws(() => context.serialize(deep), /nesting/)
  })

  it('constructs immutable composite keys from Java bytes and uses their complete identity in bulk maps', () => {
    const context = new PofContext([keyType])
    const space = new KeySpace(context)
    const frame = bytes('15919c0100004e04776573740142818080808080802040')
    const key = context.deserialize(frame)
    const other = new CompositeKey('west', 9007199254740993n)
    assert.ok(Object.isFrozen(key))
    assert.deepEqual(key, other)
    assert.deepEqual(context.serialize(key), frame)
    assert.throws(() => context.deserialize(Buffer.concat([Buffer.of(13, 1), frame])), /framing/)
    assert.throws(() => new PofContext([{ ...keyType, create: () => ({}) }]).deserialize(frame), /unexpected type/)
    const map = new PofKeyMap(space)
    map.setFromBytes(frame, key, false)
    assert.equal(map.has(other), true)
    assert.equal(map.get(other), false)
    map.set(other, 0).set(1n, 1).set(1, 2).set(-0, 3).set(0, 4)
    assert.deepEqual([...map.keys()], [key, 1n, 1, -0, 0])
    assert.deepEqual([...map.values()], [0, 1, 2, 3, 4])
    assert.equal([...map][0][0], key)
    assert.equal(map.getByBytes(frame), 0)
    assert.equal(map.delete(other), true)
    assert.equal(map.has(key), false)
    map.clear()
    assert.equal(map.size, 0)
  })
})
