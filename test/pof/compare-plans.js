/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { aggregator, QueryRecord } = require('../../lib')

// A JSON number can round a 64-bit partition word. Capture its exact decimal
// token on the test observer only, leaving the client JSON decoder unchanged.
function exactObserver (cache) {
  const observer = Object.create(cache)
  observer.toValue = bytes => {
    const json = Buffer.from(bytes)
    assert.equal(json[0], 21)
    return JSON.parse(json.subarray(1).toString(), (_, value, context) =>
      typeof value === 'number' && !Number.isSafeInteger(value) ? BigInt(context.source) : value)
  }
  return observer
}

function signature (step) {
  // Different executions may take different times and report different footprints.
  const lookups = step.indexLookupRecords.map(({ extractor, index, ordered }) =>
    [extractor, index?.split(':')[0] ?? null, ordered])
  return [step.filter, step.efficiency, step.keySetSizePre, step.keySetSizePost, lookups.sort(),
    step.subSteps.map(signature)]
}

function comparePlans (native, json) {
  assert.ok(native instanceof QueryRecord)
  assert.equal(aggregator.RecordType[native.type], json.type.enum)
  const expected = new Map()
  for (const { partitionSet: mask, steps } of json.results) {
    assert.equal(mask.partitionCount, 257)
    assert.equal(mask.bits.length, 5)
    const ids = []
    for (let i = 0; i < mask.partitionCount; ++i) {
      if (BigInt(mask.bits[Math.floor(i / 64)]) & (1n << BigInt(i % 64))) ids.push(i)
    }
    assert.ok(ids.length && !expected.has(ids.join()))
    expected.set(ids.join(), steps.map(signature))
  }
  const covered = new Set()
  for (const { partitionCount, partitions, steps } of native.results) {
    assert.equal(partitionCount, 257)
    for (const id of partitions) {
      assert.ok(!covered.has(id))
      covered.add(id)
    }
    const key = partitions.join()
    assert.deepEqual(steps.map(signature), expected.get(key))
    expected.delete(key)
  }
  assert.equal(expected.size, 0)
  assert.equal(covered.size, 257)
}

module.exports = { comparePlans, exactObserver }
