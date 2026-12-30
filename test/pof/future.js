/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { pof, PofFrame } = require('../../lib')
const { PofContext } = require('../../lib/pof-context')
const { v2 } = require('./portable')
const fixtures = require('./fixtures')

const digest = 'd7ebdeda3ab1970c5e2a8053f687f1b904ca551da93f2e73148d8b3cb6c17165'

// Explicit application values corresponding to the shared Java writeObject cases.
const tagged = {
  char: new pof.Character('€'),
  char_zero: new pof.Character('\0'),
  decimal: new pof.BigDecimal(12345600n, 4),
  decimal64: new pof.BigDecimal(12345678900001n, 5),
  decimal128: new pof.BigDecimal(1234567890123456789123456789n, 9),
  objarray: new pof.ObjectArray(['one', 2n, 1.5]),
  string_array: new pof.ObjectArray(['a', 'b']),
  sparse: new pof.SparseArray(13, [[3, 'a'], [12, 'b']])
}

const intervals = {
  year_month: new pof.YearMonthInterval(2, 3),
  time_interval: new pof.TimeInterval(4, 5, 6, 700),
  day_time: new pof.DayTimeInterval(1, 4, 5, 6, 700)
}

function editAccount (context, name, bytes, root) {
  const input = Buffer.from(bytes)
  const account = context.deserialize(input)
  input.fill(0)
  assert.equal(account.balance, 42n)
  assert.deepEqual(context.serialize(account), bytes, name)
  account.balance++
  const edited = context.serialize(account)
  const suffix = root.subarray(1)
  const expected = Buffer.concat([Buffer.from('15929c0103004e0341646101422b024e0345555203', 'hex'), suffix, Buffer.of(0x40)])
  assert.deepEqual(edited, expected, name)
  // Rebuild the same v3 record with a typed property, independent of opaque forwarding.
  const value = pof.decode(new PofFrame(root))
  const typed = new pof.UserType(10002, 3, [[0, 'Ada'], [1, 43n], [2, 'EUR'], [3, value]])
  const rebuilt = pof.encode(typed).toBuffer()
  assert.deepEqual(rebuilt, edited, name)
  const local = new PofFrame(bytes)
  assert.deepEqual(local.property(3).toBuffer(), root)
  assert.deepEqual(local.withProperty(pof.encode(43n), 1).toBuffer(), rebuilt)
  return rebuilt.toString('hex')
}

// Feed the edited records to FutureFixtures in the Java generator's order.
function editFuture () {
  const context = new PofContext([v2])
  const frames = fixtures('Future', digest)
  const edits = []
  for (const [name, bytes] of Object.entries(frames)) {
    if (!name.startsWith('suffix_')) continue
    edits.push(editAccount(context, name, bytes, frames[name.slice(7)]))
  }
  assert.equal(edits.length, 33)
  return edits
}

if (require.main === module) console.log(editFuture().join(' '))
module.exports = { digest, editAccount, editFuture, tagged, intervals }
