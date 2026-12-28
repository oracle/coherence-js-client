/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { PofContext } = require('../../lib/pof-context')
const { AccountV1, v1 } = require('./portable')

// Match tests/pof_evolution.py at oracle/coherence-py-client@e6913df9.
// EvolutionFixtures.java checks the edited frames in this order.
const suffixes = [
  '',                     // later data version, no additional fields
  '02420103610462',       // explicit Long(1), compact true and empty string
  '03939c010000416040',   // unregistered nested type 10003
  '0357024d6147a21302',   // Object[] containing a char and a decimal
  '0564'                  // explicit null
]

function editAccounts () {
  const old = new PofContext([v1])
  return suffixes.map(suffix => {
    const frame = balance => Buffer.from('15929c0103004e034164610142' + balance + suffix + '40', 'hex')
    const input = frame('2a')
    const account = old.deserialize(input)
    input.fill(0)
    assert.deepEqual(account, new AccountV1('Ada', 42n))
    assert.deepEqual(old.serialize(account), frame('2a'))
    account.balance = 43n
    const edited = old.serialize(account)
    assert.deepEqual(edited, frame('2b'))
    return edited.toString('hex')
  })
}

if (require.main === module) console.log(editAccounts().join(' '))
module.exports = editAccounts
