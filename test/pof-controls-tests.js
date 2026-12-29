/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { describe, it } = require('mocha')
const { util, event, filter, Filters, Extractors, Processors, Aggregators, SafeComparator } = require('../lib')
const { EventProjection } = require('../lib/event-projection')
const { NamedCacheClient } = require('../lib/named-cache-client')
const { PofContext } = require('../lib/pof-context')
const { MapEventResponse } = require('../lib/grpc/messages_pb')
const { PofSerializer } = require('../lib/pof')
const { Account, accountType } = require('./pof/account')

const self = Extractors.identity()
const gt = Filters.greater(self, 10)
const lt = Filters.less(self, 20)
const serializer = new PofContext([accountType])
const factory = new util.RequestFactory('controls', '', serializer)
const codec = new PofSerializer()
const hex = bytes => Buffer.from(bytes).toString('hex')
const wire = predicate => factory.keySet(predicate).getFilter_asU8()

// Additional ExternalizableHelper.toBinary examples checked with Java
// ConfigurablePofContext on CE 26.10 and 27.01-SNAPSHOT build 64.
describe('Native POF request controls', () => {
  it('matches the Java event transformer in POF and its JSON aliases and defaults', () => {
    const [pofFrame, jsonFrame] = readFileSync(join(__dirname, 'pof/ProjectionFixtures.hex'), 'utf8')
      .trim().split('\n').map(line => Buffer.from(line.split(' ')[2], 'hex'))
    const projection = new EventProjection(null, Extractors.extract('length()'))
    assert.deepEqual(factory.eventTarget(projection).bytes, pofFrame)
    const json = new util.JSONSerializer()
    const expected = json.deserialize(jsonFrame)
    // The JS controls use short aliases for built-in filters and extractors.
    for (const control of [expected.filter, expected.filter.filter,
      expected.transformer.extractorOld, expected.transformer.extractorNew]) {
      control['@class'] = control['@class'].replace(/^util\./, '')
      if (control.target === 0) delete control.target
    }
    const request = new util.RequestFactory('controls', '', json)
    assert.deepEqual(json.deserialize(request.eventTarget(projection).bytes), expected)
  })

  it('distinguishes Java filter arrays from collections and preserves boxed operands', () => {
    const cases = [
      [gt, '158601000034004001410a40'],
      [lt, '158c01000034004001411440'],
      [Filters.all(gt, lt), '153c000057028601000034004001410a408c0100003400400141144040'],
      [Filters.any(gt, lt), '153f000057028601000034004001410a408c0100003400400141144040'],
      [gt.and(lt), '153e000057028601000034004001410a408c0100003400400141144040'],
      [gt.or(lt), '159301000057028601000034004001410a408c0100003400400141144040'],
      [gt.xor(lt), '159601000057028601000034004001410a408c0100003400400141144040'],
      [Filters.not(gt), '15920100008601000034004001410a4040'],
      [Filters.between(self, 10, 20, false, false), '158001000057028601000034004001410a408c0100003400400141144040'],
      [Filters.isNull(self), '158a010000340040016440'],
      [Filters.isNotNull(self), '1589010000340040016440'],
      [gt.forKeys(new Set(['a', 'b'])), '15880100008601000034004001410a400155024e01614e016240'],
      [gt.forKeys(new Set()), '15880100008601000034004001410a4001550040'],
      [Filters.always().forKeys(new Set([0, 1, 22])), '15880100003d004001550341004101411640'],
      [Filters.in(self, new Set([1, 2])), '15870100003400400155024101410240'],
      [Filters.equal(self, null), '1584010000340040016440'],
      [Filters.equal(self, 7n), '158401000034004001420740'],
      [Filters.equal(self, false), '1584010000340040014a0040'],
      [Filters.lessEqual(self, 20), '158b01000034004001411440'],
      [Filters.greaterEqual(self, 10), '158501000034004001410a40'],
      [Filters.notEqual(self, 10), '159101000034004001410a40'],
      [Filters.never(), '1590010040'],
      [Filters.present(), '1594010040']
    ]
    for (const [predicate, expected] of cases) {
      const bytes = wire(predicate)
      assert.equal(hex(bytes), expected, predicate['@class'])
      assert.deepEqual(codec.serialize(codec.deserialize(bytes)), bytes)
    }
  })

  it('encodes extractor chains, indexes, invocation, aggregation and natural ordering', () => {
    const balance = Extractors.extract('balance')
    const ordered = factory.addIndex(balance, true, new SafeComparator())
    assert.equal(ordered.getSorted(), true)
    assert.equal(hex(ordered.getComparator_asU8()), '152b000064016140')
    assert.equal(hex(ordered.getExtractor_asU8()), '15800300004e0762616c616e636540')
    assert.deepEqual(factory.removeIndex(balance).getExtractor_asU8(), ordered.getExtractor_asU8())
    const chain = Extractors.chained('owner.length()')
    assert.equal(hex(factory.addIndex(chain).getExtractor_asU8()), '153200005702800300004e056f776e657240800300004e086c656e67746828294040')
    const extract = Processors.extract(balance)
    const invoke = factory.invokeAll(gt, extract)
    assert.deepEqual(invoke.getFilter_asU8(), wire(gt))
    assert.equal(hex(invoke.getProcessor_asU8()), '159f010000800300004e0762616c616e63654040')
    assert.deepEqual(factory.invoke('k', extract).getProcessor_asU8(), invoke.getProcessor_asU8())
    const request = factory.aggregate(gt, Aggregators.count())
    assert.equal(hex(request.getAggregator_asU8()), '151c0040')
    assert.deepEqual(request.getFilter_asU8(), wire(gt))
    assert.equal(hex(factory.entrySet(gt, new SafeComparator(false)).getComparator_asU8()), '152b00006440')
  })

  it('uses registered application types only in data positions', () => {
    const account = new Account('Ada', 42n, 'EUR')
    const operand = codec.deserialize(serializer.serialize(account))
    assert.deepEqual(codec.deserialize(wire(Filters.equal(self, account))).fields[1][1], operand)
    const keys = codec.deserialize(wire(gt.forKeys(new Set([account])))).fields[1][1]
    assert.deepEqual(keys, { type: 'List', value: [operand] })
    assert.throws(() => serializer.serialize(gt), /Unregistered POF type/)
    assert.throws(() => wire(account), /Unsupported POF filter/)
    assert.throws(() => wire(Filters.equal(self, {})), /Unregistered POF type/)
    assert.throws(() => wire(gt.forKeys(new Set([null]))), /Invalid POF key set/)
  })

  it('keeps the MapEventFilter mask, predicate and lite flag distinct', () => {
    const event = new filter.MapEventFilter(0x14)
    const request = factory.mapListenerRequest(true, event, true)
    assert.equal(request.getLite(), true)
    assert.equal(hex(request.getFilter_asU8()), '158f0100004114016440')
    assert.equal(hex(factory.mapListenerRequest(true, Filters.event(gt, 0x29)).getFilter_asU8()),
      '158f0100004129018601000034004001410a4040')
    assert.throws(() => wire(event), /Unsupported POF filter/)
    assert.throws(() => factory.mapListenerRequest(true, Filters.event(gt, 64)), /mask/)
  })

  it('accepts both absent v0 fields and a framed POF null in full updates', () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from('1564', 'hex')]) {
      const response = new MapEventResponse().setId(2).setKey(serializer.serialize('a'))
        .setOldvalue(bytes).setNewvalue(bytes)
      const update = new event.MapEvent({ name: 'events' }, response, serializer)
      assert.equal(update.key, 'a')
      assert.equal(update.oldValue, null)
      assert.equal(update.newValue, null)
    }
  })

  it('refuses unrecognized subtypes, aliases and unsupported nested controls', () => {
    class Other extends filter.GreaterFilter {}
    assert.throws(() => wire(new Other(self, 1)), /Unsupported POF/)
    assert.throws(() => wire({ '@class': 'filter.AlwaysFilter' }), /Unsupported POF/)
    assert.throws(() => wire(Filters.all(gt, Filters.event(gt))), /Unsupported POF/)
    assert.throws(() => wire(Filters.equal(Extractors.extract('substring()', [2]), 'a')), /Unsupported POF extractor/)
    assert.throws(() => factory.values(gt, { '@class': 'comparator.SafeComparator' }), /Unsupported POF comparator/)
    assert.throws(() => factory.aggregate([], Aggregators.record()), /explicit keys/)
  })

  it('bounds control recursion and element counts before building the wire tree', () => {
    const cyclic = Filters.not(gt)
    cyclic.filter = cyclic
    assert.throws(() => wire(cyclic), /Cyclic POF control/)
    let nested = gt
    for (let i = 0; i < 70; ++i) nested = Filters.not(nested)
    assert.throws(() => wire(nested), /nesting limit/)
    assert.throws(() => wire(new filter.AllFilter(new Array(100001))), /element count/)
    assert.doesNotThrow(() => wire(Filters.all(gt, gt)))
  })

  it('rejects unsupported operations before contacting gRPC', async () => {
    const cache = Object.assign(Object.create(NamedCacheClient.prototype), {
      serializer, requestFactory: factory, client: {}, session: {}
    })
    const bad = Filters.not(gt.associatedWith('west'))
    const multi = Extractors.multi([Extractors.extract('substring()', [2])])
    await assert.rejects(cache.keys(bad), /Unsupported POF/)
    await assert.rejects(cache.entries(bad), /Unsupported POF/)
    await assert.rejects(cache.values(gt, {}), /Unsupported POF comparator/)
    await assert.rejects(cache.aggregate([], Aggregators.record()), /explicit keys/)
    await assert.rejects(cache.invoke('a', Processors.invokeMutator('setBalance', 7n)), /Unsupported POF processor/)
    await assert.rejects(cache.invokeAll(bad, Processors.extract()), /Unsupported POF/)
    await assert.rejects(cache.addIndex(multi), /Unsupported POF extractor/)
    await assert.rejects(cache.removeIndex(multi), /Unsupported POF extractor/)
  })

  it('rejects malformed unary responses', async () => {
    const reply = (...args) => setImmediate(args.at(-1), null, { getValue_asU8: () => Buffer.of(21) })
    const cache = Object.assign(Object.create(NamedCacheClient.prototype), {
      serializer, requestFactory: factory,
      client: { waitForReady: (_, done) => done(), aggregate: reply, invoke: reply },
      session: { options: { readyTimeoutInMillis: 1000 }, callOptions: () => ({}) }
    })
    await assert.rejects(cache.aggregate(Aggregators.count()), /POF/)
    await assert.rejects(cache.invoke('a', Processors.extract()), /POF/)
  })

  it('preserves the JSON control path', () => {
    const json = new util.JSONSerializer()
    const request = new util.RequestFactory('json', '', json)
    const predicate = Filters.regex(self, '.*')
    assert.deepEqual(request.keySet(predicate).getFilter_asU8(), json.serialize(predicate))
    assert.deepEqual(request.invoke('a', Processors.nop()).getProcessor_asU8(), json.serialize(Processors.nop()))
  })
})
