/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { Filters, pof } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')
const { Account, accountType } = require('./pof/account')
const { CompositeKey, keyType, boxedKeyType } = require('./pof/portable')
const { fixture } = require('./view/fixture')

const predicate = Filters.present()

describe('Typed view repair queries', () => {
  it('deduplicates wire identities and keeps boxed POF keys byte-exact inside InKeySetFilter', async () => {
    const context = new PofContext([accountType, keyType])
    const { cache, queries, row, notify } = fixture(context)
    const keys = [0, -0, new pof.Float64(0), new pof.Float32(-0), new pof.Float32(0),
      true, '1', new pof.Int16(1), 1, 1n, new pof.BigInteger(1n), new pof.Octet(1),
      new pof.Float32(1), new pof.Float64(1), new pof.Float32(Number.NaN), Number.NaN,
      Buffer.of(1), Uint8Array.of(1), new CompositeKey('west', 9007199254740993n),
      new Account('Ada', 42n, 'EUR')]
    const frames = keys.map(k => context.serialize(k))
    cache.read = pass => {
      if (pass === 1) {
        for (const frame of frames) {
          const copy = Buffer.from(frame)
          notify(copy)
          notify(copy)
          copy.fill(0)
        }
        return []
      }
      return keys.map((key, i) => row(key, i))
    }
    const view = await cache.bootstrapView(predicate, { maxDirtyKeys: keys.length })
    try {
      assert.equal(queries.length, 2)
      const codec = new PofSerializer()
      const filter = codec.deserialize(context.serializeControl('filter', queries[1]))
      assert.equal(filter.typeId, 72)
      assert.deepEqual(filter.fields[1][1].value.map(node => codec.serialize(node)), frames)
      assert.equal(view.size, keys.length)
      keys.forEach((key, i) => assert.equal(view.get(key), i))
    } finally {
      await view.close()
    }
  })

  it('selects one full filtered scan before chunking if any JSON key cannot be embedded', async () => {
    const { cache, queries, dirty, row } = fixture()
    cache.read = pass => {
      if (pass === 1) {
        for (let i = 0; i < 256; i++) dirty(i)
        dirty({ id: 7 })
        return [row('stable', 8), row(1, 2)]
      }
      return [row('stable', 99), row(0, false), row({ id: 7 }, null), row('outside', 33)]
    }
    const view = await cache.bootstrapView(predicate)
    try {
      assert.equal(queries.length, 2)
      assert.equal(queries[1], queries[0])
      assert.deepEqual([...view.entries()], [['stable', 8], [0, false], [{ id: 7 }, null]])
    } finally {
      await view.close()
    }
  })

  it('retires the generation on a lossy registered key before dispatching a repair', async () => {
    const { cache, queries, notify } = fixture(new PofContext([keyType]))
    const boxed = new PofContext([boxedKeyType])
    cache.read = () => {
      notify(boxed.serialize(new CompositeKey('west', 1n)))
      return []
    }
    await assert.rejects(cache.bootstrapView(predicate), /round-trip/)
    assert.equal(queries.length, 1)
    assert.equal(cache.listener, undefined)
  })

  for (const [cause, error] of [['cancel', /stop/], ['failure', /broken/], ['wrong width', /Unexpected key/]]) {
    it('discards a partial POF repair on ' + cause + ' without retrying as a scan', async () => {
      const { cache, queries, dirty, row } = fixture(new PofContext())
      const key = new pof.Int16(1)
      const controller = new AbortController()
      cache.read = function * (pass) {
        if (pass === 1) {
          dirty(key)
          dirty(new pof.Float32(1))
          return
        }
        yield row(key, false)
        if (cause === 'failure') throw new Error('broken')
        if (cause === 'cancel') controller.abort(new Error('stop'))
        yield row(new pof.Float64(1), null)
      }
      await assert.rejects(cache.bootstrapView(predicate, { signal: controller.signal }), error)
      assert.equal(queries.length, 2)
      assert.deepEqual(queries[1].keys, new Set([key, new pof.Float32(1)]))
      assert.equal(cache.listener, undefined)
    })
  }
})
