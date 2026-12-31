/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { Extractors: E, Filters: F, Processors: P, PriorityProcessor, extractor, processor, util } = require('../lib')
const { fixture } = require('./near/fixture')
const codec = new util.JSONSerializer()
const factory = new util.RequestFactory('operands', '', codec)
const send = p => factory.invoke('one', p).getProcessor_asU8()
const composite = (read, write) => ({ '@class': 'util.extractor.CompositeUpdater', extractor: read, updater: write })
const leaf = () => new extractor.UniversalUpdater('score')

describe('JSON processor operands', () => {
  it('checks numeric operands and flags on final encoded processors', () => {
    for (const create of [P.increment, P.multiply]) {
      for (const invalid of [undefined, null, true, '1', Infinity, NaN, [], F.always(),
        { '@class': 'math.BigInt', value: '1.5' }, { '@class': 'math.BigDec', value: 'NaN' }]) {
        assert.throws(() => send(create(null, invalid)), /Invalid JSON/)
      }
      for (const invalid of [E.identity(), leaf(), F.always(), new processor.PropertyManipulator('  '),
        composite(null, leaf()), composite(E.identity(), E.identity())]) {
        assert.throws(() => send(create(invalid, 1)), /Invalid JSON/)
      }
      assert.throws(() => send(create('score', 1, 'false')), /Invalid JSON/)
    }
    for (const prefix of ['', 'util.']) {
      let calls = 0
      const replaced = {
        toJSON () {
          calls++
          return { '@class': prefix + 'processor.NumberIncrementor', postInc: false }
        }
      }
      assert.throws(() => send(new PriorityProcessor(P.nop().andThen(replaced))), /Invalid JSON/)
      assert.equal(calls, 1)
    }
  })

  it('checks updater roles recursively and requires a real method name', () => {
    for (const invalid of [F.always(), E.identity(), new processor.PropertyManipulator('Score'),
      new extractor.UniversalUpdater(''), composite(null, leaf()), composite(leaf(), leaf()),
      composite(E.identity(), null), composite(E.identity(), { toJSON: () => undefined }),
      composite(E.identity(), composite(E.identity(), E.identity()))]) {
      assert.throws(() => send(P.update(invalid, 0)), /Invalid JSON/)
    }
    for (const create of [P.invokeAccessor, P.invokeMutator]) {
      for (const name of [null, undefined, 42, '', '   ']) assert.throws(() => send(create(name)), /Invalid JSON/)
    }
    const method = P.invokeAccessor('get', 'name')
    method.args = {}
    assert.throws(() => send(method), /Invalid JSON/)
    method.args = []
    method.mutator = 0
    assert.throws(() => send(method), /Invalid JSON/)
    let deep = leaf()
    for (let i = 0; i < 65; i++) deep = composite(E.identity(), deep)
    assert.throws(() => send(P.update(deep, 7)), /JSON control limit/)
  })

  it('retains valid bytes, custom aliases, nullable data and whole-value arithmetic', () => {
    const opaque = { '@class': 'example.Control', extractor: null, updater: null }
    const data = { '@class': 'processor.NumberMultiplier', multiplier: null }
    for (const p of [P.increment(null, 0), P.multiply(null, 5n), P.multiply('a.b', -1.25),
      P.increment(new processor.PropertyManipulator('Child.Score'), 1), P.increment(opaque, 1),
      { '@class': 'processor.NumberIncrementor', increment: { '@class': 'math.BigDec', value: '1.23e-5' } },
      P.multiply(null, { '@class': 'example.CustomNumber', units: 42 }),
      { '@class': 'processor.UpdaterProcessor', value: 42 },
      { '@class': 'processor.MethodInvocationProcessor', methodName: 'size', args: null },
      { '@class': 'processor.MethodInvocationProcessor', methodName: 'size' },
      P.update(null, null), P.update(' ', 7), P.update('child.n', data), P.update(opaque, false), P.invokeMutator('put', null, data),
      P.invokeAccessor('get', 'name'), opaque]) assert.deepEqual(Buffer.from(send(p)), codec.serialize(p))
  })

  it('validates the entire chain before readiness or invalidating the near reader', async () => {
    const { cache, single } = fixture()
    const near = await cache.near()
    const warm = near.get('one')
    single[0].found(7)
    await warm
    const before = near.stats.invalidations
    cache.client.waitForReady = cache.client.invoke = cache.client.invokeAll = assert.fail
    try {
      for (const invalid of [P.increment(null, undefined), P.multiply(F.always(), 2),
        P.update(E.identity(), 1), P.invokeMutator('')]) {
        const chain = P.conditionalPut(F.always(), 99).andThen(invalid).when(F.always())
        for (const send of [() => cache.invoke('one', chain), () => cache.invokeAll(['one'], chain),
          () => cache.invokeAll(F.always(), chain), () => cache.invokeAll([], chain)]) await assert.rejects(send(), /Invalid JSON/)
      }
      assert.equal(await near.get('one'), 7)
      assert.equal(near.stats.invalidations, before)
    } finally { await near.close() }
  })
})
