/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

class Account {
  constructor (owner, balance, currency) {
    this.owner = owner
    this.balance = balance
    this.currency = currency
  }
}

const accountType = {
  typeId: 10002,
  version: 2,
  ctor: Account,
  properties: [
    { index: 0, name: 'owner', type: 'String' },
    { index: 1, name: 'balance', type: 'Long' },
    { index: 2, name: 'currency', type: 'String' }
  ]
}

module.exports = { Account, accountType }
