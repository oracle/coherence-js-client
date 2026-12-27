/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { describe, it, beforeEach, afterEach } = require('mocha')
const { Session, pof, Filters, Extractors } = require('../../lib')

for (const storage of ['pof', 'java']) {
  describe('Explicit POF widths on ' + storage + ' storage', function () {
    this.timeout(15000)
    let session, cache

    beforeEach(() => {
      session = new Session({ format: 'pof' })
      cache = session.getCache(storage + '-js-widths-' + randomUUID())
    })

    afterEach(async () => { await session.close() })

    it('distinguishes equal-valued scalar keys and boxed filter operands', async () => {
      const types = [1, 1n, true, new pof.Int16(1), new pof.Octet(1), new pof.Float32(1), new pof.Float64(1)]
      await cache.setAll(new Map(types.map(k => [k, k])))
      const rows = await cache.getAll(types)
      assert.equal(rows.size, types.length)
      const near = await cache.encoded().near()
      const values = await near.getAll(types)
      for (const k of types) {
        const copy = pof.decode(pof.encode(k))
        assert.deepEqual(pof.decode(values.get(copy)), k)
        assert.deepEqual(pof.decode(await near.get(copy)), k)
        assert.deepEqual(rows.get(copy), k)
        assert.deepEqual(await cache.get(copy), k)
        assert.equal(await cache.hasEntry(k, copy), true)
        assert.deepEqual([...await cache.keys(Filters.equal(Extractors.identity(), k))], [k])
      }
      assert.equal(near.stats.hits, types.length)
      await near.close()
    })

    it('reads lists, maps, int arrays and binary values without changing widths', async () => {
      const values = [new pof.Int16(-3), new pof.Octet(255), new pof.Float32(0.1),
        new pof.Float64(2), 9007199254740993n, new Int32Array([0, -1, 2]), Buffer.of(7), Uint8Array.of(7)]
      await cache.set('values', values)
      assert.deepEqual(await cache.get('values'), values)
      const map = new Map([[1, 2n], [1n, 3], ['a', new pof.Float32(0.25)]])
      await cache.set('map', map)
      assert.deepEqual(await cache.get('map'), map)
    })
  })
}
