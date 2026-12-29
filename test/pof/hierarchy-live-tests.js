/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { it } = require('mocha')
const { pof, Session } = require('../../lib')
const { frames, employee, promotion, oldTypes, currentTypes, OldEmployee, Employee } = require('./hierarchy')

it('exchanges inherited POF records between independent old and current sessions', async function () {
  this.timeout(15000)
  const old = new Session({ format: 'pof', pofTypes: oldTypes })
  const current = new Session({ format: 'pof', pofTypes: currentTypes })
  try {
    const name = 'pof-hierarchy-' + randomUUID()
    const writer = current.getCache(name)
    const editor = old.getCache(name)
    await writer.set('a', employee())
    const prior = await editor.get('a')
    assert.deepEqual(prior, new OldEmployee('Ada', 42n))
    assert.equal(pof.dataVersion(prior, 10105), 1)
    await editor.set('a', pof.withChanges(prior, { name: 'Grace', balance: 43n }))
    assert.deepEqual(await writer.get('a'), Object.assign(employee(), { name: 'Grace', balance: 43n }))
    assert.deepEqual((await writer.encoded().get('a')).toBuffer(), frames.oldEdit)

    await editor.set('b', new OldEmployee('Ada', 1n))
    const upgrade = await writer.get('b')
    assert.deepEqual(upgrade, Object.assign(new Employee(), { name: 'Ada', active: false, city: null, balance: 1n, bonus: null }))
    await writer.set('b', Object.assign(upgrade, promotion))
    assert.deepEqual((await writer.encoded().get('b')).toBuffer(), frames.upgrade)
    await editor.set('b', pof.withChanges(await editor.get('b'), { balance: 7n }))
    assert.deepEqual((await writer.encoded().get('b')).toBuffer(), frames.secondEdit)
    assert.deepEqual(await writer.get('b'), Object.assign(new Employee(), promotion, { balance: 7n }))
  } finally {
    await Promise.all([old.close(), current.close()])
  }
})
