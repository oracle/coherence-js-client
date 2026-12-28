/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { observe } = require('./query-recorder')
const { expectedCost } = require('./conformance/index-transfer')

const index = { extractor: '.balance', ordered: true, index: 'Partitioned: Footprint=1KB' }
const lookup = (pre, post, record = index) => ({
  indexLookupRecords: [record], keySetSizePre: pre, keySetSizePost: post
})
const scan = (pre, post) => ({ indexLookupRecords: [], keySetSizePre: pre, keySetSizePost: post })

function recorded (partials) {
  const replies = ['EXPLAIN', 'TRACE']
  const cache = {
    aggregate: async () => {
      const type = replies.shift()
      const results = partials.map(steps => ({ steps: type === 'TRACE' ? steps : steps.slice(0, 1) }))
      return { type: { enum: type }, results }
    }
  }
  return observe(cache, {}, 'balance', 'ordered', 32)
}

describe('Index transfer diagnostics', () => {
  it('distinguishes a direct lookup from a scan of just the original owner', async () => {
    const mask = '1'.repeat(10) + '0'.repeat(22)
    const keys = ['k01', 'k05', 'k09', 'k13', 'k17', 'k21', 'k25', 'k29']
    const direct = await recorded([[lookup(32, 8)]])
    const partial = await recorded([[lookup(10, 10), scan(10, 3)], [lookup(22, 5)]])
    assert.deepEqual(direct, expectedCost(mask, keys, 'complete'))
    assert.deepEqual(partial, expectedCost(mask, keys, 'partial'))
    assert.deepEqual(partial, { retained: 15, scanned: 10, scanMatches: 3 })
    assert.notDeepEqual(partial, expectedCost('0'.repeat(22) + '1'.repeat(10), keys, 'partial'))
    assert.deepEqual(expectedCost(mask, keys, 'removed'), { retained: 32, scanned: 32, scanMatches: 8 })
  })

  it('rejects missing, wrong, duplicate or unordered lookups and inconsistent scan counts', async () => {
    for (const steps of [
      [], [scan(10, 3)], [lookup(10, 3, { ...index, ordered: false })],
      [lookup(10, 3, { ...index, extractor: 'owner' })], [lookup(10, 3), lookup(3, 3)],
      [lookup(10, 10), scan(9, 3)], [lookup(10, 11)], [lookup(11, 3)]
    ]) {
      await assert.rejects(recorded([[lookup(22, 5)], steps]), assert.AssertionError)
    }
  })
})
