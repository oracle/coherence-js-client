/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { accountType } = require('./account')

class CompositeKey {
  constructor (tenant, id) {
    this.tenant = tenant
    this.id = id
    Object.freeze(this)
  }
}

const keyType = {
  typeId: 10001, version: 0, ctor: CompositeKey,
  create: ({ tenant, id }) => new CompositeKey(tenant, id),
  properties: [
    { index: 0, name: 'tenant', type: 'String' },
    { index: 1, name: 'id', type: 'Long' }
  ]
}

const boxedKeyType = {
  ...keyType,
  properties: [keyType.properties[0], { ...keyType.properties[1], boxed: true }]
}

class AccountV1 {
  constructor (owner, balance) {
    this.owner = owner
    this.balance = balance
  }
}

const v1 = { ...accountType, ctor: AccountV1, version: 1, evolvable: true, properties: accountType.properties.slice(0, 2) }
const v2 = { ...accountType, evolvable: true }

module.exports = { CompositeKey, keyType, boxedKeyType, AccountV1, v1, v2 }
