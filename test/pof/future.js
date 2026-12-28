/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { PofContext } = require('../../lib/pof-context')
const { v2 } = require('./portable')
const fixtures = require('./fixtures')

const digest = 'd7ebdeda3ab1970c5e2a8053f687f1b904ca551da93f2e73148d8b3cb6c17165'

// Feed the edited records to FutureFixtures in the Java generator's order.
function editFuture () {
  const context = new PofContext([v2])
  const frames = fixtures('Future', digest)
  const edits = []
  for (const [name, bytes] of Object.entries(frames)) {
    if (!name.startsWith('suffix_')) continue
    const input = Buffer.from(bytes)
    const account = context.deserialize(input)
    input.fill(0)
    assert.equal(account.balance, 42n)
    assert.deepEqual(context.serialize(account), bytes, name)
    account.balance++
    const edited = context.serialize(account)
    const suffix = frames[name.slice(7)].subarray(1)
    const expected = Buffer.concat([Buffer.from('15929c0103004e0341646101422b024e0345555203', 'hex'), suffix, Buffer.of(0x40)])
    assert.deepEqual(edited, expected, name)
    edits.push(edited.toString('hex'))
  }
  assert.equal(edits.length, 33)
  return edits
}

if (require.main === module) console.log(editFuture().join(' '))
module.exports = { digest, editFuture }
