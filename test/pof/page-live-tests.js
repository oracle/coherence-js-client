/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { Extractors, Filters, SafeComparator } = require('../../lib')
const { run } = require('../view/scenarios')

async function pages ({ cache, source }) {
  const data = new Map([0, 10, 1, 2, 2, 20, 2, 3, 4].map((n, i) => [String(i), n]))
  await source.setAll(data)
  data.delete('0')
  const gt = Filters.greater(Extractors.identity(), 0)
  const order = new SafeComparator()
  for (const sort of [order, undefined]) {
    const entries = cache.entryPager(gt, 2, sort)
    const rows = []
    for (const n of [2, 2, 2, 2, 0]) {
      const page = await entries.next()
      assert.equal(page.length, n)
      rows.push(...page.map(row => [row.key, row.value]))
    }
    assert.deepEqual(new Map(rows), data)
    if (sort) assert.deepEqual(rows.map(row => row[1]), [1, 2, 2, 2, 3, 4, 10, 20])
  }
  const keys = cache.keyPager(gt, 3)
  const seen = []
  for (const n of [3, 3, 2, 0]) {
    const page = await keys.next()
    assert.equal(page.length, n)
    seen.push(...page)
  }
  assert.deepEqual(seen.toSorted((a, b) => a.localeCompare(b)), [...data.keys()])
  const values = cache.valuePager(gt, 2, order)
  assert.deepEqual(await values.page(2), [3, 4])
  assert.deepEqual(await values.previous(), [2, 2])
  assert.deepEqual(await values.next(), [3, 4])
  assert.deepEqual(await values.page(3), [10, 20])
}

for (const format of ['json', 'pof']) {
  for (const store of ['pof', 'java']) {
    describe(format + ' offset paging on ' + store, function () {
      this.timeout(12000)
      it('keeps tied values and exact key associations across pages', () => run(format, store, pages))
    })
  }
}
