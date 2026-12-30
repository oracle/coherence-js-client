/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { pof, PofFrame } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const fixtures = require('./pof/fixtures')

const bytes = hex => Buffer.from(hex, 'hex')
const frames = fixtures('Reference', '79c0158041b37250acc5d4dba5868d8201b7912a6ded2f379161693d8fd53cbc')

describe('Indexed POF frame edits', () => {
  const last = 0x7ffffffe
  const record = (...fields) => pof.encode(new pof.UserType(10001, 3, [
    [1, new pof.UserType(10003, 4, [[0, new pof.Compact(1)], ...fields, [last, false]])], [7, 43n]
  ]))

  it('retains exact sibling frames and versions across insert, overwrite and delete', () => {
    const root = record()
    assert.equal(root.property(1, 1000), undefined)
    assert.deepEqual(root.property(1, 0).toBuffer(), bytes('156a'))
    assert.equal(pof.decode(root.property(1, last)), false)
    const inserted = root.withProperty(pof.encode(1n), 1, 1000)
    assert.deepEqual(inserted.toBuffer(), record([1000, 1n]).toBuffer())
    inserted.property(1).toBuffer().fill(0)
    assert.deepEqual(inserted.property(1, 1000).toBuffer(), bytes('154201'))
    const explicit = inserted.withProperty(pof.encode(null), 1, 1000)
    assert.deepEqual(explicit.toBuffer(), record([1000, null]).toBuffer())
    assert.equal(pof.decode(explicit.property(1, 1000)), null)
    assert.deepEqual(explicit.withProperty(undefined, 1, 1000).toBuffer(), root.toBuffer())
    assert.deepEqual(root.withProperty(undefined, 1, 1000).toBuffer(), root.toBuffer())
    assert.equal(root.property(1, 1000), undefined)
  })

  it('checks application record parents, complete paths and replacement frames', () => {
    for (const path of [[], [-1], [1.5], [last + 1], [0, 1], [7, 1], [1, 0, 1], Array(65).fill(0)]) {
      assert.throws(() => record().property(...path))
      assert.throws(() => record().withProperty(pof.encode(0), ...path))
    }
    assert.throws(() => new PofFrame(bytes('15150040')).property(0))
    assert.throws(() => record().withProperty(null, 0))
    assert.throws(() => record().withProperty(new PofFrame(frames.self), 0))
    assert.throws(() => new PofFrame(frames.shared).withProperty(undefined, 0))
  })

  it('revalidates the combined item, depth and byte budgets', () => {
    let nested = 1
    for (let n = 0; n < 64; n++) nested = [nested]
    for (const item of [new pof.SparseArray(100000, []), nested, Buffer.alloc(4194296)]) {
      const frame = pof.encode(item)
      assert.throws(() => record().withProperty(frame, 1, 2), /limit|excessive/)
    }
  })
})

describe('Explicit POF application graphs', () => {
  function node (name) {
    return new pof.GraphRecord(10020, 0, [[0, name], [1, null], [2, null]])
  }

  for (const [kind, expected] of Object.entries(frames)) {
    it('matches the Java ' + kind + ' graph and restores identity within a single frame', () => {
      const root = node('root')
      const child = node('child')
      root.fields[1][1] = kind === 'self' ? root : child
      root.fields[2][1] = kind === 'distinct' ? node('child') : child
      if (kind === 'back') child.fields[2][1] = root
      const encoded = pof.encodeGraph(root)
      assert.deepEqual(encoded.toBuffer(), expected)
      const decoded = pof.decodeGraph(new PofFrame(expected))
      const left = decoded.fields[1][1]
      const right = decoded.fields[2][1]
      assert.equal(left === right, kind === 'shared' || kind === 'back')
      assert.equal(left === decoded, kind === 'self')
      assert.equal(left.fields[2][1] === decoded, kind === 'back')
      assert.notEqual(decoded, pof.decodeGraph(encoded))
      assert.deepEqual(pof.encodeGraph(decoded).toBuffer(), expected)
      assert.throws(() => pof.decode(encoded), /Unsupported/)
      assert.throws(() => new PofContext().deserialize(expected), /Unsupported/)
      assert.throws(() => pof.encode(root))
    })
  }

  it('shares records across containers without accepting untracked records', () => {
    const root = node('root')
    root.fields[1][1] = new pof.ObjectArray([root, root])
    const decoded = pof.decodeGraph(pof.encodeGraph(root))
    for (const record of decoded.fields[1][1].values) assert.equal(record, decoded)
    root.fields[1][1] = new pof.UserType(10020, 0, [])
    assert.throws(() => pof.encodeGraph(root))
    assert.throws(() => pof.decodeGraph(pof.encode(1)))
    assert.throws(() => new pof.GraphRecord(4))
    assert.throws(() => pof.encodeGraph(null))
    assert.throws(() => pof.encodeGraph(new pof.GraphRecord(10020, 0, [[1, 1], [0, 0]])))
  })

  it('rejects forward, duplicate, missing and out-of-order identities and trailing bytes', () => {
    for (const hex of [
      '155f01', '155e', '155e0064', '155e0164', '155e015e01a49c010040', '155e02a49c010040',
      '155e01a49c0100005f0240', '155e01a49c0100005f0040', '155e01a49c0100005e01a49c01004040',
      '155e01a49c010000a49c01004040', '155e01a49c01004040'
    ]) assert.throws(() => new PofFrame(bytes(hex)), undefined, hex)
  })

  it('bounds unique node depth before serializing', () => {
    const root = node('root')
    let current = root
    for (let i = 0; i < 65; i++) {
      const next = node('child')
      current.fields[1][1] = next
      current = next
    }
    assert.throws(() => pof.encodeGraph(root), /nesting/)
  })
})
