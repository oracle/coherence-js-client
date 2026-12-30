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

const { Item, itemType } = require('./pof/item')
const requests = new util.RequestFactory('support', '', new PofContext([itemType]))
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
    associatedWith: [[always, 'west'], 200],
    all: [[always, always], 60],
    always: [[], 61],
    any: [[always, always], 63],
    arrayContains: [[self, 1], 67],
    arrayContainsAll: [[self, one], 65],
    arrayContainsAny: [[self, one], 66],
    between: [[self, 1, 3], 64],
    contains: [[self, 1], 67],
    containsAll: [[self, one], 65],
    containsAny: [[self, one], 66],
    equal: [[self, 1], 68],
    event: [[always], 79],
    greater: [[self, 1], 70],
    greaterEqual: [[self, 1], 69],
    in: [[self, one], 71],
    isNotNull: [[self], 73],
    isNull: [[self], 74],
    less: [[self, 1], 76],
    lessEqual: [[self, 1], 75],
    like: [[self, 'a%', '!', false], 77],
    never: [[], 80],
    not: [[always], 82],
    notEqual: [[self, 1], 81],
    present: [[], 84],
    regex: [[self, '.*'], 201]
  })

  checkBuilders(Extractors, extractor, {
    chained: [['owner.length()'], 50],
    extract: [['balance'], 192],
    identity: [[], 52],
    identityCast: [[], 52],
    key: [[], 53],
    pof: [[0, 'String'], 58],
    multi: [['owner,balance'], 54]
  })

  checkBuilders(Processors, processor, {
    conditionalPut: [[always, 1], 92],
    conditionalPutAll: [[always, entries], 93],
    conditionalRemove: [[always], 94],
    extract: [[], 95],
    increment: [['balance', 1], 96],
    invokeAccessor: [['getBalance'], 'processor'],
    invokeMutator: [['setBalance', 1], 'processor'],
    multiply: [['balance', 2], 97],
    nop: [[], 16],
    preload: [[], 98],
    script: [['js', 'example'], 'processor'],
    touch: [[], 105],
    update: [['balance', 1], 100],
    versionedPut: [[new Item(7, 1)], 101],
    versionedPutAll: [[new Map([['a', new Item(7, 1)]])], 102]
  })

  checkBuilders(Aggregators, aggregator, {
    longSum: [[self], 38],
    longMin: [[self], 37],
    longMax: [[self], 36],
    doubleSum: [[self], 33],
    doubleAverage: [[self], 30],
    doubleMin: [[self], 32],
    doubleMax: [[self], 31],
    comparableMin: [[self, new SafeComparator()], 25],
    comparableMax: [[self, new SafeComparator()], 24],
    average: [[self], 20],
    count: [[], 28],
    distinct: [[self], 29],
    groupBy: [[self, count], 34],
    max: [[self], 24],
    min: [[self], 25],
    priority: [[count], 39],
    record: [[], 251],
    reduce: [['owner'], 250],
    script: [['js', 'example', []], 'aggregator'],
    sum: [[self], 23],
    top: [[5], 252]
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
    assert.throws(() => predicate(Filters.not(always.associatedWith('west'))), /Unsupported POF filter/)
    assert.throws(() => predicate(new filter.PredicateFilter({ '@class': 'example' })), /Unsupported POF filter/)
    for (const updater of [new updaters.UniversalUpdater('setBalance()'), new updaters.CompositeUpdater('account.setBalance()')]) {
      assert.throws(() => processor(Processors.update(updater, 1n)), /POF property/)
    }
    assert.throws(() => processor(Processors.invokeAccessor('toString').when(always)), /Unsupported POF processor/)
    assert.throws(() => processor(extract.andThen(Processors.script('js', 'example'))), /Unsupported POF processor/)
    assert.throws(() => aggregator(count.andThen(Aggregators.record())), /Unsupported POF aggregator/)
    assert.throws(() => requests.addIndex(self, true, {}), /Unsupported POF comparator/)
  })
})
