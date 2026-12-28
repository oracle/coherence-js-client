/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { it } = require('mocha')
const { Session, Extractors, Filters } = require('../../lib')
const { duringGap, matches } = require('../view/recovery')
const { Account, accountType } = require('./account')
const { CompositeKey, keyType } = require('./portable')

// Same membership transitions as oracle/coherence-py-client#390.
function cases (format, storage) {
  const self = Extractors.identity()
  const tags = format === 'json' ? 'tags' : self
  const list = (...items) => format === 'json' ? { tags: items } : items
  const both = new Set(['a', 'b'])
  const checks = [
    [Filters.like(self, 'a!_%', '!', true), 'A_0', 'Abc'],
    [Filters.like(self, '0%'), '0x', '%'],
    [Filters.like(self, '0%', '0'), '%', '0x'],
    [Filters.regex(self, 'A.*'), 'Abc', 'abc'],
    [Filters.present(), null, 'changed', true],
    [Filters.equal(Extractors.key(), 'k'), 'first', 'second', true, 'k', 'other'],
    [Filters.contains(tags, 'b'), list('a', 'b'), list('a')],
    [Filters.containsAll(tags, both), list('a', 'b'), list('b')],
    [Filters.containsAny(tags, both), list('b'), list('c')]
  ]
  if (format === 'json') {
    checks.push(
      [Filters.like('label', 'A%'), { label: 'Ada' }, { label: null }],
      [Filters.like('label', 'A%'), { label: 'Ada' }, { other: 'Ada' }])
  } else if (storage === 'pof') {
    const key = new CompositeKey('west', 9007199254740993n)
    const other = new CompositeKey('east', 9007199254740992n)
    checks.push(
      [Filters.equal(Extractors.key('tenant'), 'west'), 'first', 'second', true, key, other],
      [Filters.equal(Extractors.pof(1, 'Long').fromKey(), key.id), 'first', 'second', true, key, other],
      [Filters.equal(Extractors.pof(0, 'String'), 'Ada'), new Account('Ada', 42n, 'EUR'), new Account(null, 42n, 'EUR')])
  }
  return checks
}

async function lifecycle (reader, writer, storage, [predicate, initial, changed, stays, key = 'k', excluded]) {
  const name = storage + '-view-predicate-' + randomUUID()
  const cache = reader.getCache(name)
  const source = writer.getCache(name)
  if (excluded !== undefined) await source.set(excluded, initial)
  await source.set(key, initial)
  const view = await cache.view(predicate)
  // Compare to the independent writer's query and an explicit membership
  // expectation, so matching query and listener mistakes cannot pass.
  const check = async expected => {
    await matches(view, source, predicate)
    assert.deepEqual(await Array.fromAsync(view), expected === undefined ? [] : [[key, expected]])
  }
  try {
    await check(initial)
    await source.set(key, changed)
    await check(stays ? changed : undefined)
    await source.set(key, initial)
    await check(initial)
    await source.delete(key)
    await check()
    await source.set(key, initial, 1000)
    await check(initial)
    const deadline = performance.now() + 6000
    while (view.has(key) && performance.now() < deadline) await delay(10)
    assert.equal(await source.has(key), false)
    await check()
    assert.equal(view.metrics.resyncCount, 0)
    await duringGap(cache, view, () => source.set(key, initial))
    await check(initial)
    await source.delete(key)
    await check()
    assert.equal(view.metrics.resyncCount, 1)
  } finally {
    await view.close()
  }
}

// Keep each session below Node's listener warning threshold while the
// independent cache handles run concurrently.
async function run (format, storage, checks) {
  const options = { format, pofTypes: [accountType, keyType] }
  const reader = new Session(options)
  const writer = new Session(options)
  try {
    const results = await Promise.allSettled(checks.map(c => lifecycle(reader, writer, storage, c)))
    results.forEach((result, i) => {
      if (result.status === 'rejected') {
        throw new Error(checks[i][0]['@class'] + ' failed', { cause: result.reason })
      }
    })
  } finally {
    await Promise.all([reader.close(), writer.close()])
  }
}

for (const format of ['json', 'pof']) {
  for (const storage of ['pof', 'java']) {
    const checks = cases(format, storage)
    const title = 'maintains ' + checks.length + ' ' + format + ' view predicates on ' + storage + ' storage'
    it(title + ' through expiry and recovery', async function () {
      this.timeout(30000)
      for (let i = 0; i < checks.length; i += 6) await run(format, storage, checks.slice(i, i + 6))
    })
  }
}
