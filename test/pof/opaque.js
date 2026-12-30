/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { pof, PofFrame } = require('../../lib')
const { PofContext } = require('../../lib/pof-context')
const { PofSerializer } = require('../../lib/pof')
const fixtures = require('./fixtures')

const digest = '06dec579758fb9216fdc7f444a4a34e6b6c2b8850a042716cbd16b85affe52f9'
const frames = fixtures('Opaque', digest)
class OldHolder { constructor (label = null) { this.label = label } }
const binding = { typeId: 10013, version: 0, ctor: OldHolder, evolvable: true,
  properties: [{ index: 0, name: 'label', type: 'String' }] }

// The shared Go fixture is data version zero. JS preserves unread properties
// only from a newer schema. OpaqueEvolution independently writes version one
// in Java; do not relax the existing same-version schema check for this test.
function versioned (bytes) {
  assert.equal(bytes.subarray(0, 5).toString('hex'), '159d9c0100')
  const copy = Buffer.from(bytes)
  copy[4] = 1
  return copy
}

function editOpaque (typed = false) {
  let calls = 0
  class Item { constructor () { calls++ } }
  const context = new PofContext([binding, { typeId: 10012, version: 0, ctor: Item,
    properties: [{ index: 0, name: 'value', type: 'String' }] }])
  const wire = new PofSerializer()
  const edits = []
  for (const [name, bytes] of Object.entries(frames)) {
    const original = typed ? versioned(bytes) : bytes
    const input = Buffer.from(original)
    const frame = new PofFrame(input)
    const node = wire.deserialize(input)
    input.fill(0)
    assert.deepEqual(frame.toBuffer(), original, name)
    assert.deepEqual(wire.serialize(node), original, name)
    const edited = frame.withProperty(pof.encode('edited'), 0)
    assert.deepEqual(edited.property(3).toBuffer(), frame.property(3).toBuffer(), name)
    if (typed) {
      const input = Buffer.from(original)
      const value = context.deserialize(input)
      input.fill(0)
      assert.equal(value.label, name)
      assert.deepEqual(context.serialize(value), original, name)
      value.label = 'edited'
      const updated = context.serialize(value)
      assert.equal(wire.deserialize(updated).version, 1)
      assert.deepEqual(updated, edited.toBuffer(), name)
    }
    edits.push(edited.toBuffer().toString('hex'))
  }
  assert.equal(calls, 0, 'unread fields must not invoke application constructors')
  assert.equal(edits.length, 10)
  return edits
}

if (require.main === module) console.log(editOpaque(process.argv.includes('--typed')).join(' '))
module.exports = { frames, digest, OldHolder, binding, versioned, editOpaque }
