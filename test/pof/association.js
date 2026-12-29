/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Same portable types as the Java AssociationFixtures. Java supplies the routing policy.
class Child {
  constructor (parent, id) {
    this.parent = parent
    this.id = id
  }
}

class Routed {
  constructor (partition, id) {
    this.partition = partition
    this.id = id
  }
}

const id = 9007199254740993n
const child = new Child('anchor', id)
const routed = new Routed(17, id)
const pofTypes = [
  {
    typeId: 10007, version: 0, ctor: Child, create: fields => new Child(fields.parent, fields.id),
    properties: [{ index: 0, name: 'parent', type: 'String' }, { index: 1, name: 'id', type: 'Long' }]
  },
  {
    typeId: 10008, version: 0, ctor: Routed, create: fields => new Routed(fields.partition, fields.id),
    properties: [{ index: 0, name: 'partition', type: 'Integer' }, { index: 1, name: 'id', type: 'Long' }]
  }
]

module.exports = { child, routed, pofTypes }
