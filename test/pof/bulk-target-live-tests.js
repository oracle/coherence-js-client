/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { it } = require('mocha')
const { withProcessorScenario } = require('./processor-scenario')

for (const cacheProtocol of ['v0', 'v1']) for (const storage of ['java', 'pof']) {
  it(`preserves POF setAll targets on ${cacheProtocol} with ${storage} storage`, async function () {
    this.timeout(20000)
    const options = { prefix: 'bulk-targets', cacheProtocol, format: 'pof', storage }
    await withProcessorScenario(options, async ({ cache, near, observer }) => {
      const first = [1]
      const entries = new Map([['first', first], ['other', 0], ['one', 42]])
      Object.defineProperty(first, '0', {
        get () {
          entries.set('other', 99)
          entries.delete('one')
          entries.set('new', 100)
          return 1
        }
      })
      await cache.setAll(entries)
      assert.ok(entries.has('new'))
      await observer.assertStored('one', 42)
      await observer.assertStored('other', 0)
      await observer.assertStored('new', null, false)
      assert.deepEqual(await cache.get('first'), [1])
      assert.equal(await near.get('one'), 42)
    })
  })
}
