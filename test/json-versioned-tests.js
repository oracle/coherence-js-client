/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { util, Processors: P, Filters: F, PriorityProcessor } = require('../lib')
const { fixture } = require('./near/fixture')
const codec = new util.JSONSerializer()
const factory = new util.RequestFactory('versioned-values', '', codec)
const good = () => ({ '@class': 'example.Versionable', version: 1, value: null })
const invalid = () => [null, undefined, NaN, Infinity, { toJSON: () => null }, { toJSON: () => undefined }]
const controls = value => [P.versionedPut(value, true, true),
  P.versionedPutAll(new Map([['good', good()], ['bad', value]]), true, true)]
const wrappers = p => [p, p.when(F.never()), P.conditionalPut(F.always(), 42).andThen(p), new PriorityProcessor(p)]
const senders = [p => factory.invoke('one', p), p => factory.invokeAll(['one'], p),
  p => factory.invokeAll(F.always(), p), p => factory.invokeAll([], p)]

describe('JSON versioned-write proposals', () => {
  it('rejects missing or null final proposals in every known wrapper and selector', () => {
    for (const value of invalid()) for (const p of controls(value)) for (const wrapped of wrappers(p)) {
      for (const send of senders) assert.throws(() => send(wrapped), /Missing JSON versioned-write proposal/)
    }
    const omitted = P.versionedPut(good())
    delete omitted.value
    assert.throws(() => factory.invoke('one', omitted), /versioned-write proposal/)
    for (const value of [null, undefined]) {
      const alias = { '@class': 'util.processor.VersionedPut', value }
      assert.throws(() => factory.invoke('one', alias), /versioned-write proposal/)
    }
  })

  it('validates getters and custom type-handler output after encoding', () => {
    const changed = P.versionedPut(good())
    let reads = 0
    Object.defineProperty(changed, 'value', { enumerable: true, get: () => ++reads === 1 ? good() : null })
    assert.throws(() => factory.invoke('one', changed), /versioned-write proposal/)
    class Proposal { constructor (value) { this.value = value } }
    class Handler extends util.TypeHandler {
      constructor () { super('test.VersionedProposal') }
      handles (value) { return value instanceof Proposal }
      replace (value) { return value.value }
      revive (value) { return value }
    }
    const old = util.JSONSerializer.typeHandlers.get('test.VersionedProposal')
    util.JSONSerializer.addTypeHandler(new Handler())
    try {
      for (const value of [null, undefined]) for (const p of controls(new Proposal(value))) {
        assert.throws(() => factory.invoke('one', p), /versioned-write proposal/)
      }
      const bytes = factory.invoke('one', P.versionedPut(new Proposal(good()), true, false)).getProcessor_asU8()
      assert.deepEqual(codec.deserialize(bytes).value, good())
    } finally {
      if (old) util.JSONSerializer.addTypeHandler(old)
      else util.JSONSerializer.typeHandlers.delete('test.VersionedProposal')
    }
  })

  it('preserves non-null application values, flags, empty maps and ordinary nullable writes', () => {
    for (const insert of [false, true]) for (const current of [false, true]) {
      for (const p of [P.versionedPut(good(), insert, current),
        P.versionedPutAll(new Map([['one', good()]]), insert, current), P.versionedPutAll(new Map(), insert, current)]) {
        const request = factory.invoke('one', p)
        assert.deepEqual(Buffer.from(request.getProcessor_asU8()), codec.serialize(p))
        assert.equal(codec.deserialize(request.getProcessor_asU8()).insert, insert)
        assert.equal(codec.deserialize(request.getProcessor_asU8()).return, current)
      }
    }
    for (const value of [null, 0, false, '']) {
      for (const p of [P.conditionalPut(F.always(), value), P.conditionalPutAll(F.always(), new Map([['one', value]]))]) {
        assert.deepEqual(Buffer.from(factory.invoke('one', p).getProcessor_asU8()), codec.serialize(p))
      }
    }
    const stored = { '@class': 'processor.VersionedPut', value: null }
    assert.doesNotThrow(() => factory.invoke('one', P.conditionalPut(F.always(), stored)))
    assert.doesNotThrow(() => factory.invoke('one', { '@class': 'example.CustomProcessor', value: null }))
  })

  it('validates rewritten map structure and shares the control budget across rows', () => {
    const rewrite = entries => ({ toJSON: () => ({ '@class': 'util.processor.VersionedPutAll', entries }) })
    for (const holder of [null, {}, { entries: null }, { entries: {} }, { entries: [null] }, { entries: [{}] }]) {
      assert.throws(() => factory.invoke('one', rewrite(holder)), /JSON versioned-write/)
    }
    const p = rewrite({ entries: Array.from({ length: 100000 }, (_, i) => ({ key: i, value: good() })) })
    assert.throws(() => factory.invoke('one', p), /JSON control limit/)
  })

  it('rejects before readiness, dispatch and warm near-reader invalidation', async () => {
    const { cache, single } = fixture(codec)
    const near = await cache.near()
    try {
      const fill = near.get('one')
      single[0].found(7)
      await fill
      const before = near.stats.invalidations
      cache.client.invoke = cache.client.invokeAll = cache.client.waitForReady = assert.fail
      for (const value of invalid()) for (const p of controls(value)) for (const wrapped of wrappers(p)) {
        for (const send of [() => cache.invoke('one', wrapped), () => cache.invokeAll(['one'], wrapped),
          () => cache.invokeAll(F.always(), wrapped), () => cache.invokeAll([], wrapped)]) {
          await assert.rejects(send(), /Missing JSON versioned-write proposal/)
        }
      }
      assert.equal(await near.get('one'), 7)
      assert.equal(single.length, 1)
      assert.equal(near.stats.invalidations, before)
    } finally { await near.close() }
  })
})
