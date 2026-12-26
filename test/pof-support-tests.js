/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { describe, it } = require('mocha')
const { Aggregators, Extractors, Filters, Processors, SafeComparator, extractor: updaters, filter, util } = require('../lib')
const { KeySpace } = require('../lib/key-identity')
const { NamedCacheClient } = require('../lib/named-cache-client')
const { Entry } = require('../lib/grpc/messages_pb')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')

const requests = new util.RequestFactory('support', '', new PofContext())
const codec = new PofSerializer()
const self = Extractors.identity()
const always = Filters.always()
const one = new Set([1])
const entries = new Map([['a', 1]])
const count = Aggregators.count()
const extract = Processors.extract()

// Each public static builder needs a Java type ID or an explicit local error.
// Exercise the production request fields, including nested builder dispatch.
function checkBuilders (builder, send, cases) {
  describe(builder.name, () => {
    it('classifies every public static builder', () => {
      const methods = Object.getOwnPropertyNames(builder).filter(k => typeof builder[k] === 'function')
      assert.deepEqual(new Set(Object.keys(cases)), new Set(methods))
    })
    for (const [name, [args, expected]] of Object.entries(cases)) {
      it(name, () => {
        const control = builder[name](...args)
        if (typeof expected === 'number') {
          const root = codec.deserialize(send(control))
          assert.equal(root.typeId, expected)
          assert.equal(root.version, 0)
        } else {
          assert.throws(() => send(control), { name: 'TypeError', message: 'Unsupported POF ' + expected })
        }
      })
    }
  })
}

function predicate (value) {
  return value instanceof filter.MapEventFilter
    ? requests.mapListenerRequest(true, value).getFilter_asU8()
    : requests.keySet(value).getFilter_asU8()
}

const processor = value => requests.invoke('a', value).getProcessor_asU8()
const aggregator = value => requests.aggregate(value).getAggregator_asU8()
const extractor = value => requests.addIndex(value).getExtractor_asU8()

describe('POF builder compatibility', () => {
  checkBuilders(Filters, predicate, {
    all: [[always, always], 60],
    always: [[], 61],
    any: [[always, always], 63],
    arrayContains: [[self, 1], 'comparison filter'],
    arrayContainsAll: [[self, one], 'comparison filter'],
    arrayContainsAny: [[self, one], 'comparison filter'],
    between: [[self, 1, 3], 64],
    contains: [[self, 1], 'comparison filter'],
    containsAll: [[self, one], 'comparison filter'],
    containsAny: [[self, one], 'comparison filter'],
    equal: [[self, 1], 68],
    event: [[always], 79],
    greater: [[self, 1], 70],
    greaterEqual: [[self, 1], 69],
    in: [[self, one], 71],
    isNotNull: [[self], 73],
    isNull: [[self], 74],
    less: [[self, 1], 76],
    lessEqual: [[self, 1], 75],
    like: [[self, 'a%', '!', false], 'comparison filter'],
    never: [[], 80],
    not: [[always], 82],
    notEqual: [[self, 1], 81],
    present: [[], 84],
    regex: [[self, '.*'], 'comparison filter']
  })

  checkBuilders(Extractors, extractor, {
    chained: [['owner.length()'], 50],
    extract: [['balance'], 192],
    identity: [[], 52],
    identityCast: [[], 52],
    multi: [['owner,balance'], 'extractor']
  })

  checkBuilders(Processors, processor, {
    conditionalPut: [[always, 1], 'processor'],
    conditionalPutAll: [[always, entries], 'processor'],
    conditionalRemove: [[always], 'processor'],
    extract: [[], 95],
    increment: [['balance', 1], 'processor'],
    invokeAccessor: [['getBalance'], 'processor'],
    invokeMutator: [['setBalance', 1], 'processor'],
    multiply: [['balance', 2], 'processor'],
    nop: [[], 'processor'],
    preload: [[], 'processor'],
    script: [['js', 'example'], 'processor'],
    touch: [[], 'processor'],
    update: [['balance', 1], 'processor'],
    versionedPut: [[1], 'processor'],
    versionedPutAll: [[entries], 'processor']
  })

  checkBuilders(Aggregators, aggregator, {
    average: [[self], 'aggregator'],
    count: [[], 28],
    distinct: [[self], 'aggregator'],
    groupBy: [[self, count], 'aggregator'],
    max: [[self], 'aggregator'],
    min: [[self], 'aggregator'],
    priority: [[count], 'aggregator'],
    record: [[], 'aggregator'],
    reduce: [['owner'], 'aggregator'],
    script: [['js', 'example', []], 'aggregator'],
    sum: [[self], 'aggregator'],
    top: [[5], 'aggregator']
  })

  it('preserves nested control types, extractor order and the two listener defaults', () => {
    const owner = Extractors.extract('owner')
    const length = Extractors.extract('length()')
    const chain = extractor(Extractors.chained('owner.length()'))
    assert.deepEqual(extractor(owner.andThen(length)), chain)
    assert.deepEqual(extractor(length.compose(owner)), chain)
    const condition = Filters.greater(owner.andThen(length), 1)
    const event = Filters.event(condition.and(always).forKeys(new Set(['k'])), 0x29)
    const root = codec.deserialize(predicate(event))
    assert.equal(root.fields[0][1].value, 0x29)
    const keys = root.fields[1][1]
    assert.equal(keys.typeId, 72)
    assert.equal(keys.fields[0][1].typeId, 62)
    assert.equal(codec.deserialize(predicate(Filters.event(always))).fields[0][1].value, 0x1d)
    assert.equal(codec.deserialize(predicate(Filters.event(always, filter.MapEventFilter.ALL))).fields[0][1].value, 7)
    assert.equal(codec.deserialize(requests.values(always, new SafeComparator()).getComparator_asU8()).typeId, 43)
  })

  it('rejects unknown result types without returning a partial invokeAll map', async () => {
    const stream = new EventEmitter()
    let cancelled = false
    stream.cancel = () => { cancelled = true }
    const unknown = Buffer.from('15939c010040', 'hex')
    const reply = (...args) => args.at(-1)(null, { getValue_asU8: () => unknown })
    const cache = Object.assign(Object.create(NamedCacheClient.prototype), {
      serializer: requests.serializer, requestFactory: requests,
      keySpace: new KeySpace(requests.serializer),
      client: { waitForReady: (_, done) => done(), aggregate: reply, invoke: reply, invokeAll: () => stream },
      session: { options: {}, callOptions: () => ({}) }
    })
    const failure = /Unregistered POF type ID 10003/
    await assert.rejects(cache.invoke('a', extract), failure)
    await assert.rejects(cache.aggregate(count), failure)
    const results = cache.invokeAll(extract)
    const key = requests.serializer.serialize('a')
    stream.emit('data', new Entry().setKey(key).setValue(requests.serializer.serialize(false)))
    stream.emit('data', new Entry().setKey(requests.serializer.serialize('b')).setValue(unknown))
    stream.emit('end')
    await assert.rejects(results, failure)
    assert.ok(cancelled)
  })

  it('rejects unsupported nested controls in the enclosing request', () => {
    const bad = Extractors.extract('substring', [1])
    const chain = Extractors.chained([Extractors.extract('owner'), bad])
    assert.throws(() => processor(Processors.extract(chain)), /Unsupported POF extractor/)
    assert.throws(() => predicate(Filters.event(Filters.equal(chain, 'x'))), /Unsupported POF extractor/)
    assert.throws(() => predicate(always.associatedWith('west')), /Unsupported POF filter/)
    assert.throws(() => predicate(new filter.PredicateFilter({ '@class': 'example' })), /Unsupported POF filter/)
    for (const updater of [new updaters.UniversalUpdater('setBalance'), new updaters.CompositeUpdater('account.balance')]) {
      assert.throws(() => processor(Processors.update(updater, 1n)), /Unsupported POF processor/)
    }
    assert.throws(() => processor(extract.when(always)), /Unsupported POF processor/)
    assert.throws(() => processor(extract.andThen(extract)), /Unsupported POF processor/)
    assert.throws(() => aggregator(count.andThen(count)), /Unsupported POF aggregator/)
    assert.throws(() => requests.addIndex(self, true, {}), /Unsupported POF comparator/)
  })
})
