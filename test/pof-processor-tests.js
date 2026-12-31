/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { describe, it } = require('mocha')
const { util, Filters: F, Processors: P, processor, extractor } = require('../lib')
const { Entry } = require('../lib/grpc/messages_pb')
const { PofContext } = require('../lib/pof-context')
const { fixture } = require('./near/fixture')
const { Item, itemType } = require('./pof/item')
const { Account, accountType } = require('./pof/account')
const fixtures = require('./pof/fixtures')

const frames = fixtures('Processor', 'c6344fe1c1ab04111f74588a5f8d3a8fbe1a7762b9556cb03eeeeb6ec16abbe9')
const context = new PofContext([itemType, accountType])
const factory = new util.RequestFactory('processor', '', context)
const invoke = p => factory.invoke('a', p).getProcessor_asU8()
const invokeAll = p => factory.invokeAll(['a'], p).getProcessor_asU8()

describe('POF processor controls', () => {
  it('matches the shared processor fields in unary and streamed requests', () => {
    const item = new Item(7, 1)
    const requests = {
      put: P.conditionalPut(F.always(), 1n, false),
      putNull: P.conditionalPut(F.never(), null, true),
      putAll: P.conditionalPutAll(F.always(), new Map([[1, 0n], [1n, false]])),
      remove: P.conditionalRemove(F.always(), false),
      removePrevious: P.conditionalRemove(F.never(), true),
      conditional: P.extract().when(F.never()),
      composite: P.extract().andThen(P.conditionalPut(F.always(), false, false)),
      nop: P.nop(), preload: P.preload(), touch: P.touch(),
      update: P.update('score', 0), updateNested: P.update('nested.score', null),
      increment: P.increment('score', 0), multiply: P.multiply('score', 1n, true),
      property: P.increment(new processor.PropertyManipulator('Score'), 1, true),
      isProperty: P.multiply(new processor.PropertyManipulator('Score', true), 2.5),
      incrementValue: P.increment(null, 1),
      versioned: P.versionedPut(item), insert: P.versionedPut(item, true, true),
      versionedAll: P.versionedPutAll(new Map([['a', item]]), true)
    }
    for (const send of [invoke, invokeAll]) {
      fixtures.checkFrames(frames, {
        ...Object.fromEntries(Object.entries(requests).map(([id, p]) => [id, send(p)])), results: frames.results
      })
    }
    assert.deepEqual(context.deserializeResult(frames.results), [1, 2n, null, false])
    assert.equal(context.deserializeResult(Buffer.alloc(0)), null)
    assert.equal(context.deserializeResult(Buffer.from('1564', 'hex')), null)
  })

  it('keeps the JS default return flag and honors an explicit false', () => {
    const json = new util.JSONSerializer()
    for (const create of [flag => P.conditionalRemove(F.always(), flag), flag => P.conditionalPut(F.always(), 1, flag)]) {
      assert.deepEqual(invoke(create()), invoke(create(true)))
      assert.deepEqual(invoke(create(false)), invoke(create().returnCurrent(false)))
      assert.equal(json.deserialize(json.serialize(create())).return, true)
      assert.equal(json.deserialize(json.serialize(create(false))).return, false)
    }
  })

  it('requires an explicit Versionable registration independently of the POF schema version', () => {
    const value = new Account('Ada', 42n, 'EUR')
    assert.throws(() => new PofContext([{ ...itemType, versionable: 1 }]), /registration/)
    const evolvable = new PofContext([{ ...accountType, evolvable: true }])
    assert.throws(() => evolvable.serializeControl('processor', P.versionedPut(value)), /Versionable/)
    assert.throws(() => invoke(P.versionedPut(null)), /Versionable/)
    assert.throws(() => invokeAll(P.versionedPutAll(new Map([[1, new Item(1, 1)], [1n, value]]))), /Versionable/)
  })

  it('rejects malformed controls, duplicate keys and unsupported routes before dispatch', () => {
    const cyclic = P.nop().andThen(P.extract())
    cyclic.processors.push(cyclic)
    const duplicates = new Map([[new Item(1, 2), false], [new Item(1, 2), true]])
    const routed = Object.assign(new Item(1, 1), { getAssociatedKey: () => 'west' })
    const invalid = [
      P.conditionalPutAll(F.never(), duplicates), P.conditionalPutAll(F.always(), new Map([[null, 1]])),
      P.conditionalPutAll(F.always(), new Map([[routed, 1]])), P.conditionalRemove(F.never(), 1),
      P.conditionalPut(F.event(F.always()), 1), P.update('score', {}), P.update('setValue()', 1),
      P.increment(new processor.PropertyManipulator('get()'), 1), P.multiply('score', true),
      P.increment(new extractor.UniversalUpdater('score'), 1), P.extract().andThen(P.invokeAccessor('toString')),
      P.extract().andThen(P.script('js', 'example')), new processor.CompositeProcessor(), cyclic
    ]
    for (const p of invalid) {
      assert.throws(() => invoke(p), /POF/)
      assert.throws(() => invokeAll(p), /POF/)
    }
  })

  it('discards partial results and invalidates concurrent near-cache fills on a terminal error', async () => {
    const { cache, single, bytes } = fixture(context)
    const front = await cache.near()
    const stream = new EventEmitter()
    cache.client.invokeAll = () => stream
    const pending = cache.invokeAll([1, 1n], P.increment(null, 1))
    stream.emit('data', new Entry().setKey(bytes(1)).setValue(bytes(8)))
    const during = front.get(1)
    single[0].found(7)
    assert.equal(await during, 7)
    stream.emit('error', new Error('partial update'))
    stream.emit('end')
    await assert.rejects(pending, /partial update/)
    assert.equal(front.stats.residentEntries, 0)
    await front.close()
  })
})
