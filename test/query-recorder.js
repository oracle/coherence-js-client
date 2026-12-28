/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { aggregator, Aggregators } = require('../lib')

function checkLookup (lookup, property, mode) {
  // Older CE versions prefix the extractor name with a dot.
  assert.ok(lookup.extractor === property || lookup.extractor === '.' + property, JSON.stringify(lookup))
  assert.equal(lookup.ordered, mode === 'ordered', JSON.stringify(lookup))
  if (mode === 'none') {
    assert.ok(!lookup.index, JSON.stringify(lookup))
  } else {
    assert.match(lookup.index, /^(Simple|Partitioned)/)
  }
}

function checkCount (n, limit) {
  assert.ok(Number.isInteger(n) && n >= 0 && n <= limit, 'unexpected candidate count ' + n)
}

// For a single predicate each partial has one lookup, possibly followed
// by a residual scan. Coherence may merge equivalent partials across members.
function inspect (record, type, property, mode, total) {
  assert.equal(record.type.enum, aggregator.RecordType[type])
  let before = 0
  const cost = { retained: 0, scanned: 0, scanMatches: 0 }
  for (const { steps } of record.results) {
    const [lookup, scan] = steps
    assert.ok(lookup?.indexLookupRecords.length, 'missing ' + property + ' lookup')
    for (const entry of lookup.indexLookupRecords) checkLookup(entry, property, mode)
    checkCount(lookup.keySetSizePre, total)
    before += lookup.keySetSizePre
    // EXPLAIN estimates cost. Only TRACE measures actual key reduction.
    if (type === aggregator.RecordType.EXPLAIN) {
      assert.equal(steps.length, 1, 'unexpected additional EXPLAIN steps')
      continue
    }
    assert.ok(steps.length <= 2, 'unexpected additional TRACE steps')
    checkCount(lookup.keySetSizePost, lookup.keySetSizePre)
    if (mode === 'none') assert.equal(lookup.keySetSizePost, lookup.keySetSizePre)
    cost.retained += lookup.keySetSizePost
    if (scan) {
      assert.equal(scan.indexLookupRecords.length, 0)
      assert.equal(scan.keySetSizePre, lookup.keySetSizePost)
      checkCount(scan.keySetSizePost, scan.keySetSizePre)
      cost.scanned += scan.keySetSizePre
      cost.scanMatches += scan.keySetSizePost
    }
  }
  assert.equal(before, total, 'candidate keys at the ' + property + ' lookup')
  return cost
}

async function observe (cache, predicate, property, mode, total) {
  const { EXPLAIN, TRACE } = aggregator.RecordType
  const explain = await cache.aggregate(predicate, Aggregators.record(EXPLAIN))
  inspect(explain, EXPLAIN, property, mode, total)
  const trace = await cache.aggregate(predicate, Aggregators.record(TRACE))
  return inspect(trace, TRACE, property, mode, total)
}

async function checkIndex (cache, predicate, property, mode, total, matched) {
  const cost = await observe(cache, predicate, property, mode, total)
  assert.equal(cost.retained, mode === 'none' ? total : matched, 'keys after ' + property + ' lookup')
}

module.exports = checkIndex
module.exports.observe = observe
