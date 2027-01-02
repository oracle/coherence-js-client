/*
 * Copyright (c) 2027 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { setImmediate: tick } = require('node:timers/promises')
const { afterEach, describe, it } = require('mocha')
const { event, util } = require('../lib')
const { MapListenerRequest, MapListenerResponse, MapListenerSubscribedResponse,
  MapListenerUnsubscribedResponse, MapListenerErrorResponse, MapEventResponse, CacheTruncatedResponse } = require('../lib/grpc/messages_pb')
const { UPDATE } = event.MapEventType
const codec = new util.JSONSerializer()

class Stream extends EventEmitter {
  writes = []
  cancelled = 0
  write (request, done) { this.writes.push(request); this.onWrite(request); done() }
  cancel () { this.cancelled++; setImmediate(() => this.emit('error', new Error('closed'))) }
  ack (request, uid = request.getUid()) {
    const response = new MapListenerResponse()
    if (request.getSubscribe()) response.setSubscribed(new MapListenerSubscribedResponse().setUid(uid))
    else response.setUnsubscribed(new MapListenerUnsubscribedResponse().setUid(uid))
    this.emit('data', response)
  }
  deny (request) {
    this.emit('data', new MapListenerResponse().setError(new MapListenerErrorResponse().setUid(request.getUid()).setMessage('prime denied')))
  }
  update (key = 'k', before = 10, after = 11, prime = false) {
    const change = new MapEventResponse().setId(2).setKey(codec.serialize(key))
      .setOldvalue(prime ? Buffer.alloc(0) : codec.serialize(before)).setNewvalue(codec.serialize(after))
      .setPriming(prime).setSynthetic(prime)
    this.emit('data', new MapListenerResponse().setEvent(change))
    return change
  }
}

describe('Targeted gRPC key priming', () => {
  let manager, session, streams, pending, onPrime, onOrdinary
  async function setup (timeout = 1000) {
    streams = []; pending = []
    onOrdinary = (stream, request) => stream.ack(request)
    onPrime = (stream, request) => { stream.update('k', undefined, 10, true); stream.ack(request) }
    session = Object.assign(new EventEmitter(), { scope: '',
      options: { readyTimeoutInMillis: timeout, requestTimeoutInMillis: timeout } })
    const client = { waitForReady: (_, done) => done(), events () {
      const stream = new Stream(); streams.push(stream)
      stream.onWrite = request => {
        if (request.getType() === MapListenerRequest.RequestType.KEY && request.getSubscribe() && request.getPriming()) onPrime(stream, request)
        else onOrdinary(stream, request)
      }
      return stream
    } }
    manager = new event.MapEventsManager({ name: 'targeted' }, session, client, codec, new EventEmitter())
    await manager.ensureStream()
    return streams[0]
  }
  const targeted = () => new event.MapListener({ priming: true, primingMode: 'listener' })
  function observe (listener) {
    const values = []
    listener.on(UPDATE, e => values.push([e.key, e.oldValue, e.newValue, e.priming]))
    return values
  }
  function add (listener, lite = false, signal) {
    const task = manager.registerKeyListener(listener, 'k', lite, signal)
    task.catch(() => {}); pending.push(task); return task
  }
  afterEach(async () => {
    manager?.closeEventStream()
    await Promise.allSettled(pending ?? [])
    if (session) for (const name of [event.SessionLifecycleEvent.DISCONNECTED, event.SessionLifecycleEvent.RECONNECTED]) assert.equal(session.listenerCount(name), 0)
    for (const stream of streams ?? []) assert.equal(stream.cancelled, 1, 'every owned stream closed once')
  })

  it('validates the explicit mode without changing the default', () => {
    assert.equal(new event.MapListener({ priming: true }).primingMode, 'shared')
    assert.equal(targeted().primingMode, 'listener')
    for (const options of [{ primingMode: 'listener' }, { priming: false, primingMode: 'shared' },
      { priming: true, primingMode: 'unknown' }, { priming: true, primingMode: true }]) {
      assert.throws(() => new event.MapListener(options), /primingMode/)
    }
  })

  it('refreshes only each new owner and preserves ordinary full events', async () => {
    const ordinaryStream = await setup()
    const ordinary = new event.MapListener(), first = targeted(), second = targeted()
    const regular = observe(ordinary), one = observe(first), two = observe(second)
    await add(ordinary); await add(first); await add(second, true)
    assert.equal(streams.length, 3)
    assert.deepEqual(regular, [])
    assert.deepEqual(one, [['k', null, 10, true]])
    assert.deepEqual(two, [['k', null, 10, true]])
    for (const request of ordinaryStream.writes) assert.equal(request.getPriming(), false)
    assert.ok(streams.slice(1).every(s => s.cancelled === 1))
    ordinaryStream.update()
    for (const values of [regular, one, two]) assert.deepEqual(values.at(-1), ['k', 10, 11, false])
    await add(first)
    assert.equal(streams.length, 3, 'duplicate membership does not request another prime')
  })

  it('waits for the exact prime acknowledgement and ignores temporary ordinary events', async () => {
    await setup(); let held, request
    onPrime = (stream, next) => { held = stream; request = next; stream.update('k', undefined, 10, true); stream.update() }
    const owner = targeted(), values = observe(owner), added = add(owner)
    await tick()
    assert.equal(streams.length, 2)
    assert.deepEqual(values, [])
    held.ack(request, 'wrong-uid'); await tick(); assert.deepEqual(values, [])
    held.ack(request); await added
    assert.deepEqual(values, [['k', null, 10, true]])
  })

  it('also accepts the prime after its acknowledgement', async () => {
    await setup(); let held
    onPrime = (stream, request) => { held = stream; stream.ack(request) }
    const owner = targeted(), values = observe(owner), added = add(owner)
    await tick(); assert.equal(streams.length, 2); assert.deepEqual(values, [])
    held.update('k', undefined, 12, true); await added
    assert.deepEqual(values, [['k', null, 12, true]])
  })

  it('discards an initial event on rejection and retains prior memberships', async () => {
    const ordinaryStream = await setup(), ordinary = new event.MapListener(), owner = targeted()
    const regular = observe(ordinary), values = observe(owner)
    await add(ordinary)
    onPrime = (stream, request) => { stream.update('k', undefined, 10, true); stream.deny(request) }
    await assert.rejects(add(owner), /prime denied/)
    assert.deepEqual(values, [])
    assert.equal([...manager.groups.values()][0].listeners.has(owner), false)
    ordinaryStream.update()
    assert.deepEqual(regular, [['k', 10, 11, false]])
  })

  it('retires a temporary refresh when the owning manager closes', async () => {
    await setup()
    onPrime = () => {}
    const owner = targeted(), values = observe(owner), added = add(owner)
    await tick(); assert.equal(streams.length, 2)
    manager.closeEventStream()
    await assert.rejects(added, /closed/)
    assert.deepEqual(values, [])
  })

  for (const [label, change] of [
    ['wrong key', e => e.setKey(codec.serialize('other'))],
    ['wrong event kind', e => e.setId(1)],
    ['not synthetic', e => e.setSynthetic(false)],
    ['transformed', e => e.setTransformationstate(MapEventResponse.TransformationState.TRANSFORMED)]
  ]) {
    it('rejects a private prime with ' + label, async () => {
      await setup(); const owner = targeted(), values = observe(owner)
      onPrime = (stream, request) => {
        const prime = new MapEventResponse().setId(2).setPriming(true).setSynthetic(true).setKey(codec.serialize('k'))
        change(prime); stream.emit('data', new MapListenerResponse().setEvent(prime)); stream.ack(request)
      }
      await assert.rejects(add(owner), /Invalid targeted priming/)
      assert.deepEqual(values, []); assert.equal(manager.groups.size, 0); assert.equal(manager.routes.size, 0)
    })
  }

  it('rejects duplicate primes before completion', async () => {
    await setup(); const owner = targeted(), values = observe(owner)
    onPrime = (stream, request) => { stream.update('k', null, 1, true); stream.update('k', null, 2, true); stream.ack(request) }
    await assert.rejects(add(owner), /Invalid targeted priming/)
    assert.deepEqual(values, [])
  })

  it('detaches the captured prime payload while its ACK is pending', async () => {
    await setup(); const owner = targeted(), values = observe(owner)
    onPrime = (stream, request) => {
      const prime = stream.update('k', null, 10, true)
      prime.getNewvalue_asU8().fill(0); prime.setKey(codec.serialize('changed'))
      stream.ack(request)
    }
    await add(owner)
    assert.deepEqual(values, [['k', null, 10, true]])
  })

  it('waits for the ordinary ACK before opening a private prime', async () => {
    const ordinary = await setup(); let held
    onOrdinary = (stream, request) => {
      if (request.getType() === MapListenerRequest.RequestType.KEY && request.getSubscribe()) held = request
      else stream.ack(request)
    }
    const owner = targeted(), added = add(owner)
    await tick(); assert.equal(streams.length, 1)
    ordinary.ack(held); await added; assert.equal(streams.length, 2)
  })

  it('restores a lite peer after a denied full owner refresh', async () => {
    const ordinary = await setup(), lite = new event.MapListener(), owner = targeted()
    const regular = observe(lite), values = observe(owner)
    await add(lite, true)
    onPrime = (stream, request) => stream.deny(request)
    await assert.rejects(add(owner), /prime denied/)
    const group = [...manager.groups.values()][0]
    assert.equal(group.lite, true); assert.deepEqual([...group.listeners.keys()], [lite])
    assert.equal(ordinary.writes.at(-1).getSubscribe(), true)
    assert.equal(ordinary.writes.at(-1).getLite(), true)
    ordinary.update(); assert.equal(regular.length, 1); assert.deepEqual(values, [])
  })

  for (const phase of ['before ACK', 'after ACK']) {
    it('bounds missing private events ' + phase, async () => {
      await setup(25); const owner = targeted(), values = observe(owner)
      onPrime = (stream, request) => { if (phase === 'after ACK') stream.ack(request) }
      await assert.rejects(add(owner), /timed out/)
      assert.deepEqual(values, []); assert.equal(manager.groups.size, 0)
    })
  }

  it('cancels a started private refresh and never restores the uncommitted owner', async () => {
    await setup(); onPrime = () => {}
    const controller = new AbortController(), owner = targeted(), values = observe(owner)
    const added = add(owner, false, controller.signal)
    await tick(); controller.abort(new Error('caller cancelled'))
    await assert.rejects(added, /caller cancelled/)
    await tick(); assert.equal(streams[1].cancelled, 1)
    onPrime = (stream, request) => { stream.update('k', null, 10, true); stream.ack(request) }
    await manager.ensureStream()
    assert.equal(manager.groups.size, 0); assert.deepEqual(values, [])
    assert.equal(streams.length, 3, 'recovery has no private prime for a failed owner')
  })

  it('keeps a queued cancellation separate from a pending private refresh', async () => {
    await setup(); let held, request
    onPrime = (stream, next) => { held = stream; request = next }
    const owner = targeted(), added = add(owner)
    await tick()
    const controller = new AbortController(), other = targeted(), values = observe(other)
    const queued = add(other, false, controller.signal)
    controller.abort(new Error('queued cancellation'))
    await assert.rejects(queued, /queued cancellation/)
    assert.equal(held.cancelled, 0)
    held.update('k', null, 10, true); held.ack(request); await added
    assert.deepEqual(values, []); assert.equal([...manager.groups.values()][0].listeners.size, 1)
  })

  it('restores only active targeted owners after all ordinary ACKs', async () => {
    const ordinary = await setup(), one = targeted(), two = targeted(), removed = targeted()
    const a = observe(one), b = observe(two), c = observe(removed)
    await add(one); await add(two); await add(removed)
    await manager.removeKeyListener(removed, 'k')
    ordinary.emit('error', new Error('lost'))
    let held, request
    onOrdinary = (stream, next) => {
      if (next.getType() === MapListenerRequest.RequestType.KEY && next.getSubscribe()) { held = stream; request = next }
      else stream.ack(next)
    }
    const restored = manager.ensureStream(); await tick()
    assert.equal(streams.length, 5); assert.equal(a.length, 1); assert.equal(b.length, 1)
    held.ack(request); await restored
    assert.equal(streams.length, 6, 'one refresh can serve active owners of the same key')
    assert.equal(a.length, 2); assert.equal(b.length, 2); assert.equal(c.length, 1)
    ordinary.update(); assert.equal(a.length, 2, 'retired generation cannot deliver')
    held.update(); assert.equal(a.length, 3); assert.equal(b.length, 3); assert.equal(c.length, 1)
  })

  it('keeps legacy shared primes away from targeted owners', async () => {
    const ordinary = await setup(), owner = targeted(), legacy = new event.MapListener({ priming: true })
    const targetedValues = observe(owner), shared = observe(legacy)
    await add(owner)
    onPrime = (stream, request) => { stream.update('k', null, 13, true); stream.ack(request) }
    await add(legacy)
    assert.equal(streams.length, 2)
    assert.equal(targetedValues.length, 1); assert.deepEqual(shared, [['k', null, 13, true]])
    ordinary.update(); assert.equal(targetedValues.length, 2); assert.equal(shared.length, 2)
    await manager.removeKeyListener(legacy, 'k')
    assert.equal(ordinary.writes.at(-1).getPriming(), false)
  })

  it('rechecks ownership between restored callbacks that close the manager', async () => {
    const ordinary = await setup(), first = targeted(), second = targeted(), values = observe(second)
    await add(first); await add(second)
    first.on(UPDATE, change => { if (change.priming) manager.closeEventStream() })
    ordinary.emit('error', new Error('lost'))
    await assert.rejects(manager.ensureStream(), /closed/)
    assert.equal(values.length, 1)
  })

  it('captures mutable key serialization before waiting for the ordinary ACK', async () => {
    const ordinary = await setup(); let held
    const key = { id: 42 }, owner = targeted(), values = observe(owner)
    onOrdinary = (stream, request) => {
      if (request.getType() === MapListenerRequest.RequestType.KEY && request.getSubscribe()) held = request
      else stream.ack(request)
    }
    onPrime = (stream, request) => {
      assert.deepEqual(request.getKey_asU8(), codec.serialize({ id: 42 }))
      const prime = new MapEventResponse().setId(2).setSynthetic(true).setPriming(true)
        .setKey(request.getKey_asU8()).setNewvalue(codec.serialize(null))
      stream.emit('data', new MapListenerResponse().setEvent(prime)); stream.ack(request)
    }
    const added = manager.registerKeyListener(owner, key)
    pending.push(added); key.id = 43
    await tick(); ordinary.ack(held); await added
    assert.deepEqual(values, [[{ id: 42 }, null, null, true]])
  })

  for (const lifecycle of ['truncate', 'loss']) {
    it('discards a pending sample on owning stream ' + lifecycle, async () => {
      const ordinary = await setup(); let held, request
      onPrime = (stream, next) => { held = stream; request = next; stream.update('k', null, 10, true) }
      const owner = targeted(), values = observe(owner), added = add(owner)
      await tick()
      if (lifecycle === 'loss') ordinary.emit('error', new Error('owning stream lost'))
      else ordinary.emit('data', new MapListenerResponse().setTruncated(new CacheTruncatedResponse().setCache('targeted')))
      await assert.rejects(added, /lost|truncated/)
      held.ack(request)
      assert.deepEqual(values, []); assert.equal(manager.groups.size, 0)
    })
  }
})
