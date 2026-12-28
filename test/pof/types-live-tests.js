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
  describe('Primitive arrays, BigInteger and calendar values on ' + storage + ' storage', function () {
    this.timeout(15000)
    let session, cache

    beforeEach(() => {
      session = new Session({ format: 'pof' })
      cache = session.getCache(storage + '-js-types-' + randomUUID())
    })

    afterEach(async () => { await session.close() })

    it('preserves Java primitive arrays through typed and encoded bulk operations', async () => {
      const values = new Map([
        ['booleans', new pof.BooleanArray([true, false])],
        ['bytes', Uint8Array.of(0, 255)],
        ['shorts', Int16Array.of(-32768, 0, 32767)],
        ['integers', Int32Array.of(-1, 0, 1)],
        ['longs', BigInt64Array.of(-(1n << 63n), 9007199254740993n)],
        ['floats', Float32Array.of(-0, 1.25, Infinity)],
        ['doubles', Float64Array.of(-0, Number.MIN_VALUE, -2.5)],
        ['chars', new pof.CharArray('ab\0€🥁')],
        ['empty', new pof.BooleanArray([])]
      ])
      await cache.setAll(values)
      const rows = await cache.getAll(values.keys())
      const frames = await cache.encoded().getAll(values.keys())
      assert.equal(rows.size, values.size)
      assert.equal(frames.size, values.size)
      for (const [key, value] of values) {
        assert.deepEqual(rows.get(key), value, key)
        assert.deepEqual(frames.get(key).toBuffer(), pof.encode(value).toBuffer(), key)
      }
      const near = await cache.near()
      try {
        const a = await near.get('longs')
        a[0] = 1n
        assert.deepEqual(await near.get('longs'), values.get('longs'))
        assert.equal(near.stats.hits, 1)
      } finally {
        await near.close()
      }
    })

    it('distinguishes BigInteger from Long as a key and filter operand', async () => {
      const one = new pof.BigInteger(1n)
      const big = new pof.BigInteger((1n << 127n) - 1n)
      await cache.setAll(new Map([[1n, 1n], [one, one], [big, big]]))
      assert.deepEqual(await cache.get(new pof.BigInteger(1n)), one)
      assert.equal(await cache.get(1n), 1n)
      assert.deepEqual([...await cache.keys(Filters.equal(Extractors.identity(), one))], [one])
      assert.deepEqual(await cache.set(big, one), big)
      assert.deepEqual(await cache.get(big), one)
    })

    // Java storage may materialize java.sql classes and normalize zones.
    // Check the original wire fields on matching POF storage.
    if (storage === 'pof') {
      it('retains day, time, timestamp precision and zone across replacement and bulk reads', async () => {
        const day = new pof.Date(2000, 2, 29)
        const clock = new pof.Time(3, 4, 5, 123456789, 'UTC')
        const stamp = new pof.Timestamp(day, clock)
        await cache.set('k', day)
        assert.deepEqual(await cache.get('k'), day)
        assert.deepEqual(await cache.set('k', stamp), day)
        const values = new Map([
          ['offset', new pof.Time(4, 5, 6, 1, { hours: -3, minutes: 30 })],
          ['clock', clock],
          ['local', new pof.Timestamp(day, new pof.Time(12, 34, 56))]
        ])
        await cache.setAll(values)
        values.set('k', stamp)
        const rows = await cache.getAll(values.keys())
        const frames = await cache.encoded().getAll(values.keys())
        for (const [key, value] of values) {
          assert.deepEqual(rows.get(key), value)
          assert.deepEqual(frames.get(key).toBuffer(), pof.encode(value).toBuffer())
        }
      })
    }
  })
}
