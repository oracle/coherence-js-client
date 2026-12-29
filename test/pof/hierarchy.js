/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { pof } = require('../../lib')
const { PofContext } = require('../../lib/pof-context')
const digest = '028e78900abfa2a5acf0c2dd3bda6010f7ef374ca008648a24832e2c3837486b'
const frames = require('./fixtures')('Hierarchy', digest)

class OldPerson {
  constructor (name) { this.name = name }
}
class OldEmployee extends OldPerson {
  constructor (name, balance) {
    super(name)
    this.balance = balance
    Object.freeze(this)
  }
}
class Person {}
class Region extends Person {}
class Employee extends Region {}

const name = { index: 0, name: 'name', type: 'String' }
const balance = { index: 0, name: 'balance', type: 'Long' }
const oldTypes = [
  { portable: true, typeId: 10110, version: 1, ctor: OldPerson, properties: [name] },
  { portable: true, typeId: 10101, version: 2, ctor: OldEmployee, properties: [balance],
    create: fields => new OldEmployee(fields.name, fields.balance) }
]
const currentTypes = [
  { portable: true, typeId: 10110, version: 3, ctor: Person,
    properties: [name, { index: 4, name: 'active', type: 'Boolean' }] },
  { portable: true, typeId: 10105, version: 1, ctor: Region,
    properties: [{ index: 0, name: 'city', type: 'String' }] },
  { portable: true, typeId: 10101, version: 5, ctor: Employee,
    properties: [balance, { index: 2, name: 'bonus', type: 'Long', boxed: true }] }
]
const employee = () => Object.assign(new Employee(), { name: 'Ada', active: true, city: 'London', balance: 42n, bonus: 1n })
const promotion = { name: 'Lin', active: true, city: 'Paris', balance: 0n, bonus: 0n }

function edits () {
  const old = new PofContext(oldTypes)
  const current = new PofContext(currentTypes)
  const prior = old.deserialize(frames.new)
  const oldEdit = old.serialize(pof.withChanges(prior, { name: 'Grace', balance: 43n }))
  const upgrade = current.serialize(Object.assign(current.deserialize(frames.old), promotion))
  const secondEdit = old.serialize(pof.withChanges(old.deserialize(upgrade), { balance: 7n }))
  assert.deepEqual({ oldEdit, upgrade, secondEdit }, { oldEdit: frames.oldEdit, upgrade: frames.upgrade, secondEdit: frames.secondEdit })
  return { oldEdit, upgrade, secondEdit }
}

if (require.main === module) {
  for (const frame of Object.values(edits())) console.log(frame.toString('hex'))
}

module.exports = { digest, frames, employee, promotion, oldTypes, currentTypes, OldEmployee, Person, Employee, edits }
