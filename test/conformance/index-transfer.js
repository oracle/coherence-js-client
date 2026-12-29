/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { createInterface } = require('node:readline')
const { Extractors, Filters, SafeComparator, Session } = require('../../lib')
const { Account, accountType } = require('../pof/account')
const { observe } = require('../query-recorder')
const balancedIndexes = require('./balanced-indexes')

const balance = Extractors.extract('balance')
// Both the JSON observer and the POF client must compare Java Long values.
const first = 2 ** 32
const keys = Array.from({ length: 32 }, (_, i) => 'k' + String(i).padStart(2, '0'))
const equal = { filter: Filters.equal, expected: keys.filter((_, i) => i % 4 === 1) }
const range = { filter: Filters.greater, expected: keys.filter((_, i) => i % 4 > 1) }

function account (format, n) {
  return format === 'pof'
    ? new Account('Ada', BigInt(first + n), 'EUR')
    : { '@class': 'account', owner: 'Ada', balance: first + n, currency: 'EUR' }
}

async function checkKeys (c, { filter, expected }) {
  const threshold = c.format === 'pof' ? BigInt(first + 1) : first + 1
  const actual = await Array.fromAsync(c.cache.streamKeys(filter(balance, threshold)))
  assert.deepEqual(actual.sort((a, b) => a.localeCompare(b)), expected, c.name)
}

function expectedCost (mask, expected, status) {
  if (status === 'removed') return { retained: keys.length, scanned: keys.length, scanMatches: expected.length }
  if (status === 'complete') return { retained: expected.length, scanned: 0, scanMatches: 0 }
  // oracle/coherence#244 affects only the unscoped view on the original
  // owner. Predict exactly how many keys that member scans and matches.
  assert.equal(status, 'partial')
  const original = keys.filter((_, i) => mask[i] === '1')
  const matched = original.filter(key => expected.includes(key)).length
  return { retained: original.length + expected.length - matched, scanned: original.length, scanMatches: matched }
}

async function checkPlan (c, query, status, mask) {
  const mode = status === 'removed' ? 'none' : 'ordered'
  const native = c.format === 'pof' ? { cache: c.cache, predicate: query.filter(balance, BigInt(first + 1)) } : undefined
  const cost = await observe(c.recorder, query.filter(balance, first + 1), 'balance', mode, keys.length, native)
  assert.deepEqual(cost, expectedCost(mask, query.expected, status), c.name + ' ' + status)
  await checkKeys(c, query)
  return cost
}

async function prepare (source, observer, format, store, history) {
  const name = [store, 'transfer', format, history].join('-')
  const cache = source.getCache(name)
  const c = { name, format, store, history, cache, recorder: observer.getCache(name) }
  await cache.setAll(new Map(keys.map((key, i) => [key, account(format, i % 4)])))
  if (history === 'retained' || history === 'removed') {
    await cache.addIndex(balance, true, new SafeComparator())
    await checkPlan(c, equal, 'complete')
    if (history === 'removed') await cache.removeIndex(balance)
  } else if (history === 'read') {
    await checkKeys(c, equal)
  }
  return c
}

// Wall-clock microseconds on the same host as the two JVMs. Count overlap
// with the notification, without inferring the server's execution interval.
const micros = () => Math.floor((performance.timeOrigin + performance.now()) * 1000)

async function duringJoin (cases, request) {
  // Reading any of the other caches would change its pre-transfer history.
  const retained = cases.filter(c => c.history === 'retained')
  const times = retained.map(() => [])
  async function queryPair (c, i) {
    for (const query of [equal, range]) {
      const start = micros()
      await checkKeys(c, query)
      times[i].push([start, micros()])
    }
  }
  await Promise.all(retained.map(queryPair))
  // Finish the current pair on settlement. Bound the series independently
  // of the coordinator's ownership deadline if its reply never arrives.
  const stop = new AbortController()
  const deadline = performance.now() + 50000
  const reply = request('JOIN').finally(() => stop.abort())
  const loops = retained.map(async (c, i) => {
    while (performance.now() < deadline) {
      if (stop.signal.aborted) return
      await queryPair(c, i)
    }
    assert.fail('Timed out querying ' + c.name + ' during transfer')
  })
  const [settled] = await Promise.all([reply, ...loops]).finally(() => stop.abort())
  const queries = retained.map(({ format, store }, i) => {
    const commits = settled.commits[store]
    const calls = times[i]
    assert.ok(commits.some(t => calls[0][0] < t && t < calls.at(-1)[1]), 'no transfer during ' + store + ' queries')
    const overlap = calls.filter(([start, end]) => commits.some(t => start < t && t < end)).length
    return { format, store, calls: calls.length, commits: commits.length, overlap }
  })
  return { queries, masks: settled.masks }
}

async function verify (c, mask, status) {
  assert.match(mask, /^[01]{32}$/)
  assert.ok(mask.includes('0') && mask.includes('1'), 'expected rows on both owners')
  if (status === 'partial') assert.ok(['removed', 'read'].includes(c.history))
  else assert.equal(status, 'complete')
  const equality = await checkPlan(c, equal, status, mask)
  const greater = await checkPlan(c, range, status, mask)
  await c.cache.set(keys[0], account(c.format, 1))
  const updated = { ...equal, expected: [keys[0], ...equal.expected] }
  const changed = await checkPlan(c, updated, status, mask)
  await c.cache.removeIndex(balance)
  const dropped = await checkPlan(c, updated, 'removed', mask)
  return { cache: c.name, unscoped: status, equality, greater, changed, dropped }
}

async function main () {
  const reader = createInterface({ input: process.stdin })
  const input = reader[Symbol.asyncIterator]()
  async function request (message) {
    console.log('INTEROP ' + message)
    const { value, done } = await input.next()
    assert.ok(!done, 'missing reply to ' + message)
    return JSON.parse(value)
  }
  const json = new Session({ format: 'json' })
  const observer = new Session({ format: 'json' })
  const pof = new Session({ format: 'pof', pofTypes: [accountType] })
  try {
    const cases = []
    for (const [format, source] of [['json', json], ['pof', pof]]) {
      for (const store of ['pof', 'java']) {
        for (const history of ['retained', 'removed', 'read', 'writes']) {
          cases.push(await prepare(source, format === 'json' ? json : observer, format, store, history))
        }
      }
    }
    const { queries, masks } = await duringJoin(cases, request)
    for (const c of cases) {
      if (c.history !== 'retained') await c.cache.addIndex(balance, true, new SafeComparator())
    }
    const { statuses, groups } = await request('INDEX ' + cases.map(c => c.name).join(' '))
    const results = []
    for (const c of cases) results.push(await verify(c, masks[c.store], statuses[c.name]))
    const balanced = await balancedIndexes(pof, observer, groups)
    console.log('INTEROP RESULT ' + JSON.stringify({ queries, masks, results, balanced }))
  } finally {
    reader.close()
    await Promise.all([json.close(), pof.close(), observer.close()])
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}

module.exports = { expectedCost }
