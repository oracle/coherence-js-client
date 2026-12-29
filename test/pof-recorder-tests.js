/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */


const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { aggregator, Aggregators, Filters, QueryRecord, util } = require('../lib')
const { NamedCacheClient } = require('../lib/named-cache-client')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')
const { comparePlans } = require('./pof/compare-plans')
const { Account, accountType } = require('./pof/account')

const { EXPLAIN, TRACE } = aggregator.RecordType
const frames = require('./pof/fixtures')('Recorder', '37556e510f673ee81c42695c5056835150dc5934385ffaa136eecb1aae4c8b08')
const serializer = new PofContext()
const factory = new util.RequestFactory('recorder', '', serializer)
const codec = new PofSerializer()
const integer = value => ({ type: 'Integer', value })
const list = (...value) => ({ type: 'List', value })
const user = (typeId, fields) => ({ type: 'UserType', typeId, version: 0, fields })
const partial = (mask, ...steps) => user(261, [[0, mask], [1, list(...steps)]])
const plan = (...parts) => codec.serialize(user(260, [[0, integer(0)], [1, list(...parts)]]))
const mask = (count, mode, ...fields) => user(171, [[0, integer(count)], [1, integer(mode)], ...fields])
const gaps = (...value) => [2, { type: 'int[]', value }]
const words = (...value) => [3, { type: 'long[]', value }]

function mock (reply, context = serializer) {
  return Object.assign(Object.create(NamedCacheClient.prototype), {
    serializer: context,
    requestFactory: new util.RequestFactory('recorder', '', context),
    client: { waitForReady: (_, done) => done(), aggregate: reply },
    session: { options: { readyTimeoutInMillis: 1000 }, callOptions: () => ({}) }
  })
}

describe('Native POF QueryRecorder', () => {
  it('matches both Java recorders and binds the reply to the requested mode', async () => {
    const predicate = Filters.always()
    assert.deepEqual(factory.aggregate(Aggregators.record()).getAggregator_asU8(), frames.explain)
    for (const [type, frame] of [[EXPLAIN, frames.explainAll], [TRACE, frames.traceMixed]]) {
      const agent = Aggregators.record(type)
      const cache = mock((request, metadata, options, done) => {
        assert.deepEqual(request.getAggregator_asU8(), type === TRACE ? frames.trace : frames.explain)
        assert.deepEqual(request.getFilter_asU8(), factory.keySet(predicate).getFilter_asU8())
        agent.type.enum = 'changed'
        done(null, { getValue_asU8: () => frame })
      })
      const actual = await cache.aggregate(predicate, agent)
      assert.ok(actual instanceof QueryRecord)
      assert.equal(actual.type, type)
      assert.ok(Object.isFrozen(actual) && Object.isFrozen(actual.results))
      assert.deepEqual(actual, serializer.deserializeResult(frame))
    }
    for (const frame of Object.values(frames)) {
      assert.deepEqual(codec.serialize(codec.deserialize(frame)), frame)
    }
  })

  it('decodes all four partition forms, nested steps and signed durations', () => {
    const read = frame => serializer.deserializeResult(frame).results
    assert.deepEqual(read(frames.empty), [])
    assert.deepEqual(read(frames.none)[0].partitions, [])
    const [full] = read(frames.explainAll)
    assert.equal(full.partitionCount, 257)
    assert.deepEqual(full.partitions, Array.from({ length: 257 }, (_, i) => i))
    const [step] = full.steps
    assert.deepEqual(step, {
      filter: 'GreaterFilter', efficiency: 101, keySetSizePre: 10, keySetSizePost: 4, durationMillis: -1n,
      indexLookupRecords: [{ extractor: 'balance', index: 'Simple: Footprint=128B, Size=3', ordered: true }],
      subSteps: []
    })
    for (const value of [full, full.partitions, full.steps, step, step.indexLookupRecords, step.indexLookupRecords[0]]) {
      assert.ok(Object.isFrozen(value))
    }
    const [first, second] = read(frames.traceMixed)
    assert.deepEqual(first.partitions, [0, 63, 128, 256])
    assert.deepEqual(second.partitions, full.partitions.filter(id => !first.partitions.includes(id)))
    assert.deepEqual(first.steps[0].indexLookupRecords, [{ extractor: 'balance', index: null, ordered: false }])
    assert.deepEqual(first.steps.map(s => [s.keySetSizePre, s.keySetSizePost]), [[3, 3], [3, 1]])
    assert.equal(second.steps[0].durationMillis, 2n ** 34n)
    const [parent] = read(frames.nested)[0].steps
    assert.equal(parent.filter, 'AndFilter')
    assert.equal(parent.keySetSizePost, 0)
    assert.deepEqual(parent.subSteps.map(s => [s.filter, s.keySetSizePost]), [['GreaterFilter', 4], ['EqualsFilter', 0]])
  })

  it('rejects invalid partition masks and incompatible partial records', () => {
    for (const bad of [
      mask(0, 3), mask(100001, 3), mask(10, 4), mask(10, 0, gaps(1)), mask(10, 1),
      mask(10, 1, gaps(0, 0)), mask(10, 1, gaps(-1)), mask(10, 1, gaps(3, 7)),
      mask(65, 2, words(0n)), mask(65, 2, words(0n, 2n)), mask(65, 2, gaps(0, 1)),
      mask(10, 1, gaps(0), words(1n))
    ]) assert.throws(() => serializer.deserializeResult(plan(partial(bad))), /partition/)
    const all = mask(10, 3)
    const step = [[0, { type: 'String', value: 'step' }], [5, list()], [6, list()]]
    const invalid = user(263, [[0, { type: 'String', value: 'id' }], [2, integer(1)]])
    for (const bytes of [
      plan(partial(all, user(262, [step[0], [5, list(invalid)], step[2]]))),
      plan(partial(all, user(262, [step[0], step[1], [6, list({ type: 'null' })]]))),
      codec.serialize(user(260, [[0, integer(0)], [1, { type: 'Object[]', value: [] }]])),
      plan(partial(all), partial(all)), plan(partial(all), partial(mask(20, 0))),
      plan({ ...partial(all), version: 1 }), plan(partial(all, user(262, [...step, [7, integer(1)]]))),
      plan(partial(all, user(262, step.slice(0, 2)))), plan(partial(all, user(263, step))),
      codec.serialize(user(260, [[1, list()]])), codec.serialize(user(260, [[0, integer(2)], [1, list()]]))
    ]) assert.throws(() => serializer.deserializeResult(bytes), TypeError)
    assert.throws(() => serializer.deserializeResult(frames.traceMixed.subarray(0, -1)))
    assert.throws(() => serializer.deserializeResult(Buffer.concat([frames.empty, Buffer.of(64)])))
    assert.throws(() => serializer.deserialize(frames.empty))
  })

  it('rejects unexpected responses without calling application readers', async () => {
    let calls = 0
    const context = new PofContext([{ ...accountType, create: fields => { calls++; return fields } }])
    const account = context.serialize(new Account('Ada', 42n, 'EUR'))
    for (const bytes of [
      undefined, Buffer.alloc(0), Buffer.of(21, 100), frames.traceMixed, frames.explain,
      account, plan(codec.deserialize(account))
    ]) {
      const cache = mock((...args) => args.at(-1)(null, bytes && { getValue_asU8: () => bytes }), context)
      await assert.rejects(cache.aggregate(Aggregators.record()))
    }
    assert.equal(calls, 0)
  })

  it('rejects key restrictions, nested recorders and invalid modes before dispatch', async () => {
    const recorder = Aggregators.record()
    const keys = Filters.always().forKeys(new Set(['a']))
    const cache = mock(() => assert.fail('unexpected dispatch'))
    for (const selection of [[], ['a'], keys, Filters.not(keys), Filters.always().associatedWith('b')]) {
      await assert.rejects(cache.aggregate(selection, recorder), TypeError)
    }
    class Custom extends aggregator.QueryRecorder {}
    for (const value of [
      new Custom(TRACE), Aggregators.record(2), Aggregators.priority(recorder),
      Aggregators.groupBy('owner', recorder), Aggregators.count().andThen(recorder)
    ]) await assert.rejects(cache.aggregate(value), TypeError)
  })

  it('detects divergent masks and nested index lookups in independent plan comparisons', () => {
    const native = serializer.deserializeResult(frames.nested)
    const steps = structuredClone(native.results[0].steps)
    const bits = [-1, -1, -1, -1, 1]
    const json = { type: { enum: 'TRACE' }, results: [{ steps, partitionSet: { partitionCount: 257, bits } }] }
    steps[0].durationMillis = 0
    const entry = steps[0].subSteps[0].indexLookupRecords[0]
    entry.index = 'Simple: Footprint=2KB, Size=3'
    comparePlans(native, json)
    bits[3] = 0
    assert.throws(() => comparePlans(native, json), assert.AssertionError)
    bits[3] = -1
    entry.ordered = false
    assert.throws(() => comparePlans(native, json), assert.AssertionError)
  })
})
