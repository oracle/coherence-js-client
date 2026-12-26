/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { describe, it } = require('mocha')
const { Extractors, Filters, Session, util } = require('../lib')

describe('JSON key-restricted queries', function () {
  this.timeout(15000)
  const predicate = Filters.greater(Extractors.identity(), 10)

  it('retains the predicate and serializes an owned array for the registered alias', () => {
    const json = new util.JSONSerializer()
    const requests = new util.RequestFactory('scores', '', json)
    const keys = new Set([true, 1, false, 0, '', '🥁'])
    const restricted = predicate.forKeys(keys)
    keys.clear()
    const expected = {
      '@class': 'filter.InKeySetFilter',
      filter: json.deserialize(json.serialize(predicate)),
      keys: [true, 1, false, 0, '', '🥁']
    }
    for (const request of [requests.entrySet(restricted), requests.keySet(restricted), requests.values(restricted)]) {
      assert.deepEqual(json.deserialize(request.getFilter_asU8()), expected)
    }
    assert.deepEqual(json.deserialize(json.serialize(predicate.forKeys(new Set()))).keys, [])
  })

  it('limits membership to the requested matching keys, including falsy keys', async () => {
    const session = new Session()
    try {
      const cache = session.getCache('pof-for-keys-' + randomUUID())
      await cache.setAll(new Map([[true, 11], [1, 12], [false, 0], [0, 13], ['', 14], ['🥁', 15], ['other', 16]]))
      const selected = new Set([true, false, 0, '', '🥁', 'absent'])
      const result = new Map()
      for await (const e of cache.streamEntries(predicate.forKeys(selected))) result.set(e.key, e.value)
      assert.deepEqual(result, new Map([[true, 11], [0, 13], ['', 14], ['🥁', 15]]))
      assert.equal(await (await cache.entries(predicate.forKeys(new Set()))).size, 0)
      await cache.destroy()
    } finally {
      await session.close()
    }
  })
})
