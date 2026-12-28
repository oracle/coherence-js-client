/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { aggregator, Aggregators } = require('../lib')

function checkLookup (lookup, mode) {
  assert.equal(lookup.ordered, mode === 'ordered', JSON.stringify(lookup))
  if (mode === 'none') {
    assert.ok(!lookup.index, JSON.stringify(lookup))
  } else {
    assert.match(lookup.index, /^(Simple|Partitioned)/)
  }
}

// A lookup record exists even for a scan. Check the index itself and aggregate
// counts across partial results, excluding any subsequent entry scan.
async function checkIndex (cache, predicate, property, mode, total, matched) {
  const { EXPLAIN, TRACE } = aggregator.RecordType
  for (const type of [EXPLAIN, TRACE]) {
    const record = await cache.aggregate(predicate, Aggregators.record(type))
    assert.equal(record.type.enum, aggregator.RecordType[type])
    let before = 0
    let after = 0
    for (const step of record.results.flatMap(result => result.steps)) {
      // Older CE versions prefix the extractor name with a dot.
      const lookup = step.indexLookupRecords.find(r => r.extractor === property || r.extractor === '.' + property)
      if (!lookup) continue
      checkLookup(lookup, mode)
      before += step.keySetSizePre
      after += step.keySetSizePost
    }
    assert.equal(before, total, 'candidate keys at the ' + property + ' lookup')
    // EXPLAIN estimates cost. TRACE measures actual key reduction.
    if (type === TRACE) {
      assert.equal(after, mode === 'none' ? total : matched, 'keys after ' + property + ' lookup')
    }
  }
}

module.exports = checkIndex
