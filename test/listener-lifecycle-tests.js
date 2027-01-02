/*
 * Copyright (c) 2026, 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter, getEventListeners } = require('node:events')
const { setImmediate: tick } = require('node:timers/promises')
const { afterEach, describe, it } = require('mocha')
const { event, Extractors, Filters, util } = require('../lib')
const { InvalidationListener } = require('../lib/events')
const { NearCacheGroup } = require('../lib/near-cache')
const { KeySpace } = require('../lib/key-identity')
const { NamedCacheClient } = require('../lib/named-cache-client')
const { OptionalValue, MapListenerRequest, MapListenerResponse, MapListenerSubscribedResponse,
  MapListenerUnsubscribedResponse, MapListenerErrorResponse, MapEventResponse } = require('../lib/grpc/messages_pb')

const { RESET, READY } = event.ListenerLifecycleEvent
const { DISCONNECTED, RECONNECTED } = event.SessionLifecycleEvent
const { UPDATE } = event.MapEventType
const json = new util.JSONSerializer()
const selector = () => Filters.event(Filters.always(), 0x29)
const listener = () => new event.MapListener()

class Stream extends EventEmitter {
  writes = []
  cancelled = 0
  write (request, callback) {
    this.writes.push(request)
    this.onWrite?.(request, callback)
  }

  cancel () {
    this.cancelled++
    setImmediate(() => this.emit('error', new Error('cancelled')))
  }

  get last () { return this.writes.at(-1) }

  ack (request = this.last, uid = request.getUid(), subscribe = request.getSubscribe()) {
    const response = new MapListenerResponse()
    if (subscribe) response.setSubscribed(new MapListenerSubscribedResponse().setUid(uid))
    else response.setUnsubscribed(new MapListenerUnsubscribedResponse().setUid(uid))
    this.emit('data', response)
  }

  deny (request = this.last) {
    const error = new MapListenerErrorResponse().setMessage('denied').setUid(request.getUid())
    this.emit('data', new MapListenerResponse().setError(error))
  }

  update (request = this.last, key = 'key') {
    const change = new MapEventResponse().setId(2).setKey(json.serialize(key))
      .setOldvalue(json.serialize(1)).setNewvalue(json.serialize(2))
    if (request.getFilterid()) change.setFilteridsList([request.getFilterid()])
    this.emit('data', new MapListenerResponse().setEvent(change))
  }

  projected (id) {
    const change = new MapEventResponse().setId(2).setKey(json.serialize('key'))
      .setTransformationstate(MapEventResponse.TransformationState.TRANSFORMED)
      .setOldvalue(json.serialize(5)).setNewvalue(json.serialize(7)).setSynthetic(true)
      .setFilteridsList([id, id])
    this.emit('data', new MapListenerResponse().setEvent(change))
  }
}

describe('Acknowledged v0 listener lifecycle', () => {
  let manager, session, streams, cache
  async function setup (timeout = 1000, waitForReady = (_, ready) => ready()) {
    streams = []
    session = Object.assign(new EventEmitter(), {
      options: { readyTimeoutInMillis: timeout, requestTimeoutInMillis: timeout },
      scope: '', callOptions: () => ({})
    })
    const client = { waitForReady, events () {
      const stream = new Stream()
      streams.push(stream)
      return stream
    } }
    cache = Object.assign(Object.create(NamedCacheClient.prototype), {
      cacheName: 'events', session, client, serializer: json, internalEmitter: new EventEmitter(),
      keySpace: new KeySpace(json), fronts: new NearCacheGroup(),
      requestFactory: new util.RequestFactory('events', '', json)
    })
    EventEmitter.call(cache)
    cache.setupEventHandlers()
    manager = new event.MapEventsManager(cache, session, client, json, cache.internalEmitter)
    cache.mapEventsHandler = manager
    await tick()
    return streams[0]
  }

  afterEach(async () => {
    await manager.closeEventStream()
    for (const type of [DISCONNECTED, RECONNECTED]) assert.equal(session.listenerCount(type), 0)
    assert.equal(manager.routes.size, 0)
    assert.equal(manager.groups.size, 0)
  })

  it('withdraws every cache before reentrant session and listener reset callbacks', async () => {
    const first = await setup()
    first.ack()
    first.onWrite = r => first.ack(r)
    const resident = [true, true]
    const observations = []
    // Public session callbacks also observe the complete withdrawal.
    session.on(DISCONNECTED, () => observations.push(['session', ...resident]))
    const sibling = new event.MapEventsManager(cache, session, cache.client, json, new EventEmitter())
    await tick()
    const second = streams[1]
    second.ack()
    second.onWrite = r => second.ack(r)
    try {
      const user = listener()
      user.on(RESET, () => observations.push(['listener', ...resident]))
      await subscribed(first, user, 'k')
      for (const [i, owner] of [[0, manager], [1, sibling]]) {
        const front = new InvalidationListener()
        front.on(RESET, () => { resident[i] = false })
        await owner.registerKeyListener(front, 'k', true)
      }
      session.emit(DISCONNECTED)
      assert.deepEqual(observations, [['listener', false, false], ['session', false, false]])
      assert.equal(first.cancelled, 1)
      assert.equal(second.cancelled, 1)
      first.update()
      assert.equal(observations.length, 2)
    } finally {
      sibling.closeEventStream()
      session.removeAllListeners(DISCONNECTED)
    }
  })

  async function subscribed (stream, user, target = selector(), lite = false) {
    const done = cache.addMapListener(user, target, lite)
    await tick()
    stream.ack()
    await done
    return stream.last
  }

  async function nearSetup () {
    const stream = await setup()
    stream.ack()
    stream.onWrite = request => stream.ack(request)
    let reads = 0
    cache.client.get = (...args) => args.at(-1)(null, new OptionalValue().setPresent(true).setValue(json.serialize(++reads)))
    const front = await cache.near()
    assert.equal(await front.get('key'), 1)
    assert.equal(await front.get('key'), 1)
    stream.onWrite = undefined
    return { stream, front }
  }

  it('rejects final event masks without owners and restores only the captured valid selector', async () => {
    const stream = await setup()
    stream.ack()
    stream.onWrite = request => stream.ack(request)
    const user = listener()
    const target = selector()
    let origin = 4
    target.toJSON = () => ({ '@class': 'util.filter.CacheEventFilter', mask: 7, syntheticMask: origin,
      filter: Filters.always() })
    const initial = stream.writes.length
    await assert.rejects(cache.addMapListener(user, target), /event origin/)
    await assert.rejects(cache.removeMapListener(user, target), /event origin/)
    assert.equal(stream.writes.length, initial)
    assert.equal(manager.groups.size, 0)
    assert.equal(manager.routes.size, 0)
    origin = 3
    await cache.addMapListener(user, target)
    const bytes = Buffer.from(stream.last.getFilter_asU8())
    origin = 4
    await assert.rejects(cache.removeMapListener(user, target), /event origin/)
    assert.equal(manager.groups.size, 1)
    session.emit(DISCONNECTED)
    session.emit(RECONNECTED)
    await tick()
    const next = streams[1]
    next.onWrite = request => next.ack(request)
    next.ack()
    await manager.ensureStream()
    assert.deepEqual(Buffer.from(next.last.getFilter_asU8()), bytes)
    assert.equal(manager.groups.size, 1)
    origin = 3
    await cache.removeMapListener(user, target)
    assert.deepEqual(Buffer.from(next.last.getFilter_asU8()), bytes)
    assert.equal(manager.groups.size, 0)
    assert.equal(manager.routes.size, 0)
  })

  it('bypasses readers throughout both ACKs of each shared listener mode switch', async () => {
    const { stream, front } = await nearSetup()
    const user = listener()
    let value = 1
    for (const lite of [false, true]) {
      const changed = lite ? cache.removeMapListener(user) : cache.addMapListener(user)
      await tick()
      assert.equal(stream.last.getSubscribe(), false)
      assert.equal(front.stats.residentEntries, 0)
      assert.equal(await front.get('key'), ++value)
      stream.ack()
      await tick()
      assert.equal(stream.last.getSubscribe(), true)
      assert.equal(stream.last.getLite(), lite)
      assert.equal(await front.get('key'), ++value)
      assert.equal(front.stats.residentEntries, 0)
      stream.ack()
      await changed
      assert.equal(await front.get('key'), ++value)
      assert.equal(await front.get('key'), value)
    }
    assert.equal(front.stats.bypasses, 4)
    assert.equal(front.stats.hits, 3)
    stream.onWrite = request => stream.ack(request)
    await front.close()
  })

  it('resumes readers on a refused unsubscribe or after an acknowledged rollback', async () => {
    const { stream, front } = await nearSetup()
    const user = listener()
    const first = cache.addMapListener(user)
    await tick()
    stream.deny()
    await assert.rejects(first, /denied/)
    assert.equal(await front.get('key'), 2)
    assert.equal(await front.get('key'), 2)
    const second = cache.addMapListener(user)
    await tick()
    stream.ack()
    await tick()
    stream.deny()
    await tick()
    assert.equal(stream.last.getLite(), true)
    assert.equal(await front.get('key'), 3)
    assert.equal(front.stats.residentEntries, 0)
    stream.ack()
    await assert.rejects(second, /denied/)
    assert.equal(await front.get('key'), 4)
    assert.equal(await front.get('key'), 4)
    assert.equal(stream.cancelled, 0)
    stream.onWrite = request => stream.ack(request)
    await front.close()
  })

  it('retires siblings during reconnect without waiting for transport or the shared ACK', async () => {
    const { stream, front } = await nearSetup()
    const second = await cache.near()
    const survivor = await cache.near()
    let connect
    const ready = cache.client.waitForReady
    cache.client.waitForReady = (_, done) => { connect = done }
    stream.emit('end')
    const opening = manager.ensureStream()
    await front.close()
    assert.ok(front.closed)
    cache.client.waitForReady = ready
    connect()
    await tick()
    const next = streams[1]
    next.ack()
    await tick()
    await second.close()
    assert.equal(await survivor.get('key'), 2)
    assert.equal(survivor.stats.bypasses, 1)
    next.ack()
    assert.equal(await opening, next)
    assert.equal(next.writes.length, 2)
    assert.equal(next.cancelled, 0)
    assert.equal([...manager.groups.values()][0].listeners.size, 1)
    assert.equal(await survivor.get('key'), 3)
    assert.equal(await survivor.get('key'), 3)
    next.update()
    assert.equal(survivor.stats.residentEntries, 0)
    next.onWrite = request => next.ack(request)
    await survivor.close()
    assert.equal(manager.groups.size, 0)
  })

  it('unsubscribes the last reader closed mid-restore before reusing its selector', async () => {
    const { stream, front } = await nearSetup()
    stream.emit('end')
    const opening = manager.ensureStream()
    await tick()
    const next = streams[1]
    next.ack()
    await tick()
    const pending = next.last
    await front.close()
    const replacement = cache.near()
    next.onWrite = request => next.ack(request)
    next.ack(pending)
    await opening
    const fresh = await replacement
    assert.deepEqual(next.writes.slice(1).map(request => request.getSubscribe()), [true, false, true])
    assert.equal(next.writes[2].getFilterid(), pending.getFilterid())
    assert.equal(manager.routes.size, 1)
    assert.equal(await fresh.get('key'), 2)
    await fresh.close()
    assert.equal(manager.routes.size, 0)
  })

  it('cancels a queued near reader without touching the outstanding listener', async () => {
    const stream = await setup()
    stream.ack()
    const other = cache.addMapListener(listener(), 'k')
    await tick()
    const controller = new AbortController()
    const pending = cache.near({ signal: controller.signal })
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    await assert.rejects(cache.near({ signal: controller.signal }), { name: 'AbortError' })
    assert.equal(stream.cancelled, 0)
    stream.ack()
    await other
    assert.equal(manager.groups.size, 1)
    assert.equal(stream.writes.length, 2)
    assert.equal(cache.fronts.stores.size, 0)
  })

  it('retires a cancelled near subscription and ignores its late ACK', async () => {
    const stream = await setup()
    stream.ack()
    const controller = new AbortController()
    const pending = cache.near({ signal: controller.signal })
    await tick()
    assert.equal(stream.writes.length, 2)
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    stream.ack()
    assert.equal(stream.cancelled, 1)
    assert.equal(manager.groups.size, 0)
    assert.equal(cache.fronts.stores.size, 0)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })

  it('reads synthetic and priming independently without decoding payloads or inferring expiry', async () => {
    const stream = await setup()
    stream.ack()
    const serializer = { deserialize: () => assert.fail('unexpected decode') }
    for (const synthetic of [false, true]) {
      for (const priming of [false, true]) {
        const wire = new MapEventResponse().setId(3).setSynthetic(synthetic).setPriming(priming)
          .setKey(Uint8Array.of(1)).setOldvalue(Uint8Array.of(2)).setNewvalue(Uint8Array.of(3))
        const change = new event.MapEvent(cache, wire, serializer)
        wire.setSynthetic(!synthetic).setPriming(!priming)
        assert.equal(change.synthetic, synthetic)
        assert.equal(change.priming, priming)
        assert.equal(change.expired, undefined)
      }
    }
  })

  it('delivers once per listener across provisional, filter and key routes for each notification', async () => {
    const stream = await setup()
    stream.ack()
    const seen = []
    const record = () => seen.push('user')
    const user = listener().on(UPDATE, record).on(UPDATE, () => seen.push('second handler'))
    const other = listener().on(UPDATE, record)
    const internal = new InvalidationListener().on(UPDATE, () => seen.push('invalidate'))
    await subscribed(stream, user, 'key')
    await cache.addMapListener(internal, 'key')
    await cache.addMapListener(other, 'key')
    const first = await subscribed(stream, user)
    const pending = cache.addMapListener(user)
    await tick()
    const second = stream.last
    assert.notEqual(first.getFilterid(), second.getFilterid())
    const change = new MapEventResponse().setId(2).setKey(json.serialize('key'))
      .setFilteridsList([first.getFilterid(), second.getFilterid(), first.getFilterid()])
    const response = new MapListenerResponse().setEvent(change)
    stream.emit('data', response)
    stream.ack()
    await pending
    const expected = ['invalidate', 'user', 'second handler', 'user']
    assert.deepEqual(seen, expected)
    // Equal subsequent notifications are independent, even with the same object.
    stream.emit('data', response)
    assert.deepEqual(seen, expected.concat(expected))
    seen.length = 0
    await cache.removeMapListener(user, 'key')
    stream.emit('data', response)
    assert.deepEqual(seen, expected)
    stream.onWrite = request => stream.ack(request)
    await cache.removeMapListener(user, selector())
    await cache.removeMapListener(user)
    seen.length = 0
    stream.emit('data', response)
    assert.deepEqual(seen, ['invalidate', 'user'])
  })

  it('routes transformed events once per matching filter ID and never to same-key listeners', async () => {
    const stream = await setup()
    stream.ack()
    stream.onWrite = request => stream.ack(request)
    const seen = []
    const watch = (label, user = listener()) => user.on(UPDATE, change => seen.push([label, change.newValue]))
    await cache.addMapListener(watch('key'), 'key')
    await cache.addMapListener(watch('internal', new InvalidationListener()), 'key')
    const selected = watch('selected')
    await cache.addMapListener(selected, selector())
    const id = stream.last.getFilterid()
    await cache.addMapListener(watch('ordinary'))
    const other = stream.last.getFilterid()
    const { TRANSFORMED, TRANSFORMABLE, NON_TRANSFORMABLE } = MapEventResponse.TransformationState
    function push (state, value, ...ids) {
      const change = new MapEventResponse().setId(2).setKey(json.serialize('key')).setNewvalue(json.serialize(value))
        .setTransformationstate(state).setFilteridsList(ids)
      stream.emit('data', new MapListenerResponse().setEvent(change))
    }
    push(TRANSFORMED, 5, id, id)
    push(TRANSFORMABLE, 'hello', other)
    await cache.removeMapListener(selected, selector())
    push(TRANSFORMED, 7, id)
    push(TRANSFORMED, 8)
    push(NON_TRANSFORMABLE, 'after')
    assert.deepEqual(seen, [
      ['selected', 5], ['internal', 'hello'], ['ordinary', 'hello'], ['key', 'hello'],
      ['internal', 'after'], ['key', 'after']
    ])
  })

  it('shares one frozen projection, isolates near invalidation and retries a denied close', async () => {
    const { stream, front } = await nearSetup()
    const calls = []
    const watch = label => change => calls.push([label, change.type, change.key, change.oldValue, change.newValue, change.synthetic])
    const length = Extractors.extract('length()')
    const first = cache.listenProjected(null, length, watch('A'))
    length.name = 'changed'
    await tick()
    const request = stream.last
    assert.equal(request.getLite(), false)
    const id = request.getFilterid()
    stream.projected(id)
    stream.ack()
    const a = await first
    const b = await cache.listenProjected(Filters.always(), Extractors.extract('length()'), watch('B'))
    stream.update(request)
    stream.projected(id)
    await a.close()
    assert.equal(stream.last, request)
    const close = b.close()
    await tick()
    assert.equal(stream.last.getSubscribe(), false)
    assert.equal(stream.last.getFilterid(), id)
    assert.deepEqual(stream.last.getFilter_asU8(), request.getFilter_asU8())
    stream.deny()
    await assert.rejects(close, /denied/)
    stream.projected(id)
    stream.onWrite = request => stream.ack(request)
    await b.close()
    stream.projected(id)
    assert.deepEqual(calls, ['A', 'A', 'B', 'B'].map(label => [label, UPDATE, 'key', 5, 7, true]))
    assert.equal(await front.get('key'), 1)
    await front.close()
  })

  it('rejects unsupported projections and pre-cancelled changes before sending', async () => {
    const stream = await setup()
    stream.ack()
    const self = Extractors.identity()
    const watch = () => {}
    for (const property of [
      Extractors.key(), Extractors.pof(0), Extractors.multi('a,b'), Extractors.extract('substring', [1]),
      Extractors.chained([]), Extractors.chained([self, Extractors.key()]), Extractors.extract('()')
    ]) {
      await assert.rejects(cache.listenProjected(null, property, watch), /projection extractor/)
    }
    await assert.rejects(cache.listenProjected(selector(), self, watch), /predicate/)
    await assert.rejects(cache.listenProjected(null, self, null), /callback/)
    await assert.rejects(cache.listenProjected(null, self, watch, AbortSignal.abort()), { name: 'AbortError' })
    assert.equal(stream.writes.length, 1)
    stream.onWrite = request => stream.ack(request)
    const sub = await cache.listenProjected(null, Extractors.chained('owner.length()'), watch)
    await assert.rejects(sub.close(AbortSignal.abort()), { name: 'AbortError' })
    assert.equal(stream.writes.length, 2)
    await sub.close()
    assert.equal(stream.writes.length, 3)
  })

  it('only allows key priming and delivers the initial value before the ACK', async () => {
    const stream = await setup()
    stream.ack()
    assert.throws(() => new event.MapListener({ priming: 'false' }), /boolean/)
    const user = new event.MapListener({ priming: true, captureRejections: true })
    for (const args of [[], [true], [null], [selector()]]) {
      await assert.rejects(cache.addMapListener(user, ...args), /single key/)
    }
    assert.equal(stream.writes.length, 1)
    const received = []
    user.on(UPDATE, change => received.push([change.key, change.newValue, change.priming, change.synthetic]))
    const added = cache.addMapListener(user, false, false)
    await tick()
    assert.equal(stream.last.getPriming(), true)
    const change = new MapEventResponse().setId(2).setKey(json.serialize(false))
      .setNewvalue(json.serialize(7)).setPriming(true).setSynthetic(true)
    stream.emit('data', new MapListenerResponse().setEvent(change))
    assert.deepEqual(received, [[false, 7, true, true]])
    stream.ack()
    await added
    stream.update(stream.last, false)
    assert.deepEqual(received[1], [false, 2, false, false])
    stream.onWrite = request => stream.ack(request)
    await cache.removeMapListener(user, false)
    assert.equal(stream.last.getPriming(), true)
    assert.equal(stream.last.getSubscribe(), false)
  })

  it('tracks shared key priming through registration, rejection and downgrade', async () => {
    const stream = await setup()
    stream.ack()
    const ordinary = listener()
    const first = new event.MapListener({ priming: true })
    const second = new event.MapListener({ priming: true })
    const options = () => stream.writes.slice(1).map(request => [request.getSubscribe(), request.getPriming()])
    const ack = request => stream.ack(request)
    stream.onWrite = ack
    await cache.addMapListener(ordinary, 'k')
    stream.onWrite = request => request.getPriming() ? stream.deny(request) : ack(request)
    await assert.rejects(cache.addMapListener(first, 'k'), /denied/)
    assert.deepEqual(options(), [[true, false], [false, false], [true, true], [true, false]])
    stream.onWrite = ack
    await cache.addMapListener(first, 'k')
    await cache.addMapListener(second, 'k')
    await cache.removeMapListener(first, 'k')
    assert.deepEqual(options().slice(4), [[false, false], [true, true]])
    await cache.removeMapListener(second, 'k')
    await cache.removeMapListener(ordinary, 'k')
    assert.deepEqual(options().slice(6), [[false, true], [true, false], [false, false]])
  })

  it('detaches only the new view if its second subscription fails', async () => {
    const stream = await setup()
    stream.ack()
    const existing = listener()
    const removal = Filters.event(Filters.always(), 0x14)
    await subscribed(stream, existing, removal, true)
    cache.streamViewEntries = () => assert.fail('scan before ACK')
    stream.onWrite = request => stream.deny(request)
    await assert.rejects(cache.bootstrapView(Filters.always()), /denied/)
    await tick()
    assert.equal(manager.groups.size, 1)
    assert.deepEqual([...manager.routes.values()][0].listeners, new Map([[existing, true]]))
    assert.equal(stream.cancelled, 0)
  })

  it('retires a loading view on stream loss before restoring ordinary subscriptions', async () => {
    const stream = await setup()
    stream.ack()
    const existing = listener()
    await subscribed(stream, existing, selector())
    stream.onWrite = request => stream.ack(request)
    cache.streamViewEntries = () => {
      stream.emit('end')
      return []
    }
    await assert.rejects(cache.bootstrapView(Filters.always()), /invalidated/)
    assert.equal(manager.routes.size, 0)
    assert.equal(manager.groups.size, 1)
    assert.deepEqual([...manager.groups.values()][0].listeners, new Map([[existing, false]]))
  })

  it('bounds an unanswered view ACK and never starts a scan after timeout', async () => {
    const stream = await setup()
    stream.ack()
    stream.onWrite = request => { if (request.getLite()) stream.ack(request) }
    let scans = 0
    cache.streamViewEntries = () => {
      scans++
      return []
    }
    await assert.rejects(cache.bootstrapView(Filters.always(), { timeoutMillis: 50 }), /timed out/)
    stream.ack()
    await tick()
    assert.equal(scans, 0)
    assert.equal(manager.groups.size, 0)
    assert.equal(manager.routes.size, 0)
  })

  it('waits for both new ACKs after disconnect and retries a rejected replacement without publishing', async () => {
    const stream = await setup()
    stream.ack()
    stream.onWrite = request => stream.ack(request)
    let scans = 0
    cache.streamViewEntries = () => {
      scans++
      return []
    }
    const view = cache.createView(Filters.always())
    await view.whenReady()
    session.emit(DISCONNECTED)
    assert.throws(() => view.entries(), /not synchronized/)
    session.emit(RECONNECTED)
    session.emit(RECONNECTED)
    await tick()
    assert.equal(streams.length, 2)
    const next = streams[1]
    const rejected = Promise.withResolvers()
    let deny = true
    next.onWrite = request => {
      if (deny && request.getSubscribe() && !request.getLite()) {
        deny = false
        next.deny(request)
        rejected.resolve()
      } else next.ack(request)
    }
    next.ack()
    await rejected.promise
    assert.equal(scans, 1)
    assert.equal(view.ready, false)
    await view.whenReady()
    assert.equal(scans, 2)
    assert.equal(manager.groups.size, 2)
    assert.equal(manager.routes.size, 2)
    await view.close()
    assert.equal(manager.groups.size, 0)
    assert.equal(manager.routes.size, 0)
  })

  it('closes a queued view without cancelling an unrelated listener awaiting its ACK', async () => {
    const stream = await setup()
    stream.ack()
    const added = cache.addMapListener(listener(), 'k')
    await tick()
    const view = cache.createView(Filters.always(), { timeoutMillis: 50 })
    await view.close()
    assert.equal(stream.cancelled, 0)
    stream.ack()
    await added
    assert.equal(manager.groups.size, 1)
  })

  it('cleans up a missing unsubscribe ACK before close completes', async () => {
    const stream = await setup()
    stream.ack()
    stream.onWrite = request => stream.ack(request)
    cache.streamViewEntries = () => []
    const view = cache.createView(Filters.always(), { timeoutMillis: 50 })
    await view.whenReady()
    stream.onWrite = undefined
    await view.close()
    assert.equal(stream.cancelled, 1)
    assert.equal(manager.groups.size, 0)
    assert.equal(manager.routes.size, 0)
  })

  it('matches ACK type and UID, routes pre-ACK events and retires the original filter ID', async () => {
    const stream = await setup()
    const user = listener()
    let events = 0
    user.on(UPDATE, () => ++events)
    let settled = false
    const added = cache.addMapListener(user, selector()).then(() => { settled = true })
    const init = stream.last
    assert.equal(init.getType(), MapListenerRequest.RequestType.INIT)
    stream.ack(init, 'other')
    stream.ack(init, init.getUid(), false)
    await tick()
    assert.equal(stream.writes.length, 1)
    stream.onWrite = request => stream.update(request)
    stream.ack()
    await tick()
    stream.onWrite = undefined
    const registration = stream.last
    assert.equal(events, 1)
    stream.ack(init)
    stream.deny(init)
    stream.ack(registration, registration.getUid(), false)
    await tick()
    assert.equal(settled, false)
    stream.ack()
    stream.ack()
    await added
    const removed = cache.removeMapListener(user, selector()).then(() => { settled = false })
    await tick()
    assert.equal(stream.last.getFilterid(), registration.getFilterid())
    assert.equal(stream.last.getSubscribe(), false)
    stream.ack(registration)
    stream.ack(stream.last, 'wrong', false)
    await tick()
    assert.equal(settled, true)
    stream.update(registration)
    stream.ack()
    stream.update(registration)
    await removed
    stream.update(registration)
    assert.equal(events, 2)
    assert.equal(manager.routes.size, 0)
    assert.equal(manager.groups.size, 0)
  })

  it('rejects INIT and queued registrations without publishing a route', async () => {
    const stream = await setup()
    const calls = [manager.ensureStream(), cache.addMapListener(listener(), selector()), cache.addMapListener(listener(), 'key')]
    stream.deny()
    await Promise.all(calls.map(call => assert.rejects(call, /denied/)))
    assert.equal(stream.writes.length, 1)
    assert.equal(stream.cancelled, 1)
    assert.equal(manager.groups.size, 0)
    assert.equal(manager.routes.size, 0)
  })

  it('rolls back denied subscribe and preserves a member on denied unsubscribe', async () => {
    const stream = await setup()
    stream.ack()
    let received = 0
    const user = listener().on(UPDATE, () => received++)
    const adding = cache.addMapListener(user, selector())
    await tick()
    const denied = stream.last
    stream.deny()
    stream.update(denied)
    await assert.rejects(adding, /denied/)
    stream.update(denied)
    assert.equal(received, 0)
    const first = await subscribed(stream, user)
    const removing = cache.removeMapListener(user, selector())
    await tick()
    stream.deny()
    await assert.rejects(removing, /denied/)
    stream.update(first)
    assert.equal(received, 1)
    assert.equal(manager.routes.size, 1)
    assert.equal(manager.groups.size, 1)
  })

  it('shares two equal views and a public listener, upgrades and downgrades on ACK', async () => {
    const stream = await setup()
    stream.ack()
    const history = []
    const a = listener().on(RESET, () => history.push('reset')).on(READY, () => history.push('ready'))
      .on(UPDATE, () => history.push('a'))
    const b = listener().on(UPDATE, () => history.push('b'))
    const user = listener().on(UPDATE, () => history.push('public'))
    const first = await subscribed(stream, a, selector(), true)
    await cache.addMapListener(b, selector(), true)
    assert.equal(stream.writes.length, 2)
    const add = cache.addMapListener(user, selector())
    await tick()
    assert.equal(stream.last.getSubscribe(), false)
    assert.equal(stream.last.getFilterid(), first.getFilterid())
    stream.ack()
    await tick()
    const full = stream.last
    assert.equal(full.getLite(), false)
    assert.notEqual(full.getFilterid(), first.getFilterid())
    stream.update(first)
    stream.update(full)
    stream.ack()
    await add
    assert.deepEqual(history, ['reset', 'a', 'b', 'public', 'ready'])
    const remove = cache.removeMapListener(user, selector())
    await tick()
    stream.ack()
    await tick()
    assert.equal(stream.last.getLite(), true)
    stream.ack()
    await remove
    await cache.removeMapListener(a, selector())
    stream.update()
    assert.deepEqual(history.slice(5), ['reset', 'ready', 'b'])
    assert.equal(manager.routes.size, 1)
    assert.equal(manager.groups.size, 1)
  })

  it('reloads key and projected views across a shared full-to-lite departure route change', async () => {
    const stream = await setup()
    stream.ack()
    const all = Filters.always()
    const departures = Filters.event(all, 0x14)
    const full = listener()
    await subscribed(stream, full, departures)
    stream.onWrite = request => stream.ack(request)
    const identity = cache.keySpace.fromKey('k')
    let scans = 0
    cache.streamViewKeys = () => ++scans <= 2 ? [identity] : []
    cache.streamViewEntries = () => ++scans <= 2 ? [{ identity, value: 7, valueBytes: json.serialize(7) }] : []
    const keys = await cache.keyView(all)
    const values = await cache.projectedView(all, n => n * 2)
    assert.equal(keys.has('k'), true)
    assert.equal(values.get('k'), 14)

    stream.onWrite = undefined
    const remove = cache.removeMapListener(full, departures)
    await tick()
    assert.equal(stream.last.getSubscribe(), false)
    stream.ack()
    await tick()
    assert.equal(stream.last.getSubscribe(), true)
    assert.equal(stream.last.getLite(), true)
    assert.throws(() => keys.has('k'), /not synchronized/)
    assert.throws(() => values.get('k'), /not synchronized/)
    assert.equal(scans, 2)
    stream.onWrite = request => stream.ack(request)
    stream.ack()
    await remove
    await Promise.all([keys.whenReady(), values.whenReady()])
    assert.equal(scans, 4)
    for (const view of [keys, values]) {
      assert.equal(view.metrics.resyncCount, 1)
      assert.equal(view.has('k'), false)
      await view.close()
    }
    assert.equal(manager.groups.size, 0)
  })

  it('restores the previous payload and users before rejecting a failed mode switch', async () => {
    const stream = await setup()
    stream.ack()
    let count = 0
    const original = listener().on(UPDATE, () => ++count)
    await subscribed(stream, original, 'key', true)
    const changing = cache.addMapListener(listener().on(UPDATE, () => { count += 10 }), 'key', false)
    await tick()
    stream.ack()
    await tick()
    stream.deny()
    await tick()
    assert.equal(stream.last.getSubscribe(), true)
    assert.equal(stream.last.getLite(), true)
    stream.ack()
    await assert.rejects(changing, /denied/)
    stream.update()
    assert.equal(count, 1)
    assert.equal(manager.groups.size, 1)
  })

  it('cancels only the queued operation and retires an uncertain in-flight stream', async () => {
    const stream = await setup()
    stream.ack()
    const first = new AbortController()
    const second = new AbortController()
    const active = cache.addMapListener(listener(), selector(), true, first.signal)
    const queued = cache.addMapListener(listener(), selector(), true, second.signal)
    await tick()
    second.abort()
    await assert.rejects(queued, { name: 'AbortError' })
    assert.equal(stream.cancelled, 0)
    first.abort()
    await assert.rejects(active, { name: 'AbortError' })
    await tick()
    assert.equal(stream.cancelled, 1)
    for (const { signal } of [first, second]) assert.equal(getEventListeners(signal, 'abort').length, 0)
    assert.equal(manager.groups.size, 0)
    assert.equal(manager.routes.size, 0)
  })

  for (const terminal of ['end', 'close', 'error']) {
    it('rejects pending and queued calls on ' + terminal, async () => {
      const stream = await setup()
      stream.ack()
      const calls = [cache.addMapListener(listener(), 0), cache.addMapListener(listener(), '')]
      await tick()
      stream.emit(terminal, new Error('stream error'))
      await Promise.all(calls.map(p => assert.rejects(p, /stream/)))
      assert.equal(manager.routes.size, 0)
      assert.equal(manager.groups.size, 0)
    })
  }

  it('times out a missing ACK and ignores its late arrival', async () => {
    const stream = await setup(30)
    stream.ack()
    const user = listener()
    await assert.rejects(cache.addMapListener(user, selector()), /timed out/)
    stream.ack()
    assert.equal(stream.cancelled, 1)
    assert.equal(manager.groups.size, 0)
    assert.equal(manager.routes.size, 0)
  })

  it('rejects unacknowledged INIT on close even before the channel is ready', async () => {
    let ready
    await setup(1000, (_, callback) => { ready = callback })
    const queued = cache.addMapListener(listener(), selector())
    await cache.release()
    await assert.rejects(queued, /closed/)
    ready()
    await tick()
    assert.equal(streams.length, 0)
  })

  it('recovers from stream-only loss and waits for every new ACK, ignoring old generations', async () => {
    let stream = await setup()
    stream.ack()
    let resets = 0
    let recovered = 0
    let events = 0
    const user = listener().on(RESET, () => ++resets).on(READY, () => ++recovered).on(UPDATE, () => ++events)
    await subscribed(stream, user, selector(), true)
    await subscribed(stream, user, 'other')
    for (let i = 0; i < 4; ++i) {
      const stale = stream
      if (i === 0) stale.emit('end')
      else {
        session.emit(DISCONNECTED)
        session.emit(RECONNECTED)
      }
      const ready = manager.ensureStream()
      await tick()
      stream = streams.at(-1)
      assert.notEqual(stale, stream)
      assert.equal(stale.cancelled, 1)
      for (const type of ['data', 'end', 'close']) assert.equal(stale.listenerCount(type), 0)
      assert.equal(resets, i + 1)
      stream.ack()
      await tick()
      const restored = stream.last
      assert.equal(restored.getLite(), true)
      stale.update(restored)
      stale.ack(restored)
      stream.update(restored)
      stream.ack()
      await tick()
      assert.equal(recovered, i)
      assert.equal(stream.last.getLite(), false)
      assert.equal(events, i + 1)
      stream.ack()
      await ready
      assert.equal(recovered, i + 1)
      assert.equal(manager.routes.size, 2)
      assert.equal(session.listenerCount(RECONNECTED), 1)
    }
  })

  it('isolates throwing and rejecting callbacks from another consumer', async () => {
    const stream = await setup()
    stream.ack()
    const warnings = []
    const emit = process.emitWarning
    const faulty = listener().on(UPDATE, () => { throw new Error('user') })
      .on(UPDATE, async () => { throw new Error('async user') })
    let updates = 0
    await subscribed(stream, faulty)
    await cache.addMapListener(listener().once(UPDATE, () => ++updates), selector())
    try {
      process.emitWarning = e => warnings.push(e.message)
      stream.update()
      stream.update()
      await tick()
    } finally {
      process.emitWarning = emit
    }
    assert.equal(updates, 1)
    assert.deepEqual(warnings.toSorted((a, b) => a.localeCompare(b)), ['async user', 'async user', 'user', 'user'])
  })

  it('does not treat a v0 lifecycle notice as the matching mutation confirmation', async () => {
    const stream = await setup(30)
    stream.ack()
    const { mutationAttempt } = require('../lib/mutation')
    const { UncertainMutationError } = require('../lib')
    cache.client.truncate = (_request, _headers, options) => {
      mutationAttempt(options).sent = true
      cache.internalEmitter.emit(event.MapLifecycleEvent.TRUNCATED, cache.name)
    }
    await assert.rejects(cache.truncate(), error => error instanceof UncertainMutationError &&
      /timed out/.test(error.cause.message))
    assert.equal(cache.active, true)
  })

  it('waits for INIT before truncate and releases waiters on a transport gap', async () => {
    const stream = await setup()
    let calls = 0
    cache.client.truncate = () => { ++calls }
    const pending = cache.truncate()
    await tick()
    assert.equal(calls, 0)
    stream.ack()
    await tick()
    assert.equal(calls, 1)
    stream.emit('end')
    await assert.rejects(pending, /stream ended/)
    assert.equal(cache.internalEmitter.listenerCount(RESET), 0)
    assert.equal(cache.internalEmitter.listenerCount(event.MapLifecycleEvent.TRUNCATED), 1)
  })

  it('rejects channel failure, failed writes and a missing INIT ACK', async () => {
    await setup(30, (_deadline, ready) => ready(new Error('unreachable')))
    await assert.rejects(manager.ensureStream(), /unreachable/)
    await manager.closeEventStream()
    const stalled = await setup(30)
    await assert.rejects(manager.ensureStream(), /timed out/)
    assert.equal(stalled.cancelled, 1)
    await manager.closeEventStream()
    const stream = await setup()
    stream.ack()
    stream.onWrite = (_, callback) => callback(new Error('write failed'))
    await assert.rejects(cache.addMapListener(listener(), 'a'), /write failed/)
    assert.equal(stream.cancelled, 1)
    assert.equal(manager.routes.size, 0)
  })

  it('cancels an unacknowledged removal and restores the retained key on the next generation', async () => {
    const stream = await setup()
    stream.ack()
    let count = 0
    const user = listener().on(UPDATE, () => ++count)
    await subscribed(stream, user, 'key')
    const controller = new AbortController()
    const remove = cache.removeMapListener(user, 'key', controller.signal)
    await tick()
    controller.abort()
    await assert.rejects(remove, { name: 'AbortError' })
    const ready = manager.ensureStream()
    await tick()
    const next = streams.at(-1)
    next.ack()
    await tick()
    next.ack()
    await ready
    stream.ack()
    stream.update()
    next.update()
    assert.equal(count, 1)
    assert.equal(manager.groups.size, 1)
  })

  it('does not declare a partially restored stream ready, and retries the whole set', async () => {
    const stream = await setup()
    stream.ack()
    let recovered = 0
    const user = listener().on(READY, () => recovered++)
    await subscribed(stream, user, 'a')
    await subscribed(stream, user, 'b')
    stream.emit('end')
    const failed = manager.ensureStream()
    await tick()
    const partial = streams.at(-1)
    partial.ack()
    await tick()
    partial.ack()
    await tick()
    partial.deny()
    await assert.rejects(failed, /denied/)
    assert.equal(recovered, 0)
    assert.equal(manager.routes.size, 0)
    const ready = manager.ensureStream()
    await tick()
    const next = streams.at(-1)
    for (let i = 0; i < 3; i++) {
      next.ack()
      await tick()
    }
    await ready
    assert.equal(recovered, 1)
    assert.equal(manager.routes.size, 2)
  })

  it('queues closing one equal subscription during bootstrap without removing the others', async () => {
    const stream = await setup()
    stream.ack()
    const a = listener()
    const b = listener()
    const added = cache.addMapListener(a, selector())
    const retained = cache.addMapListener(b, selector())
    const removed = cache.removeMapListener(a, selector())
    await tick()
    stream.ack()
    await Promise.all([added, retained, removed])
    assert.equal(stream.writes.length, 2)
    assert.deepEqual([...manager.routes.values()][0].listeners, new Map([[b, false]]))
    await cache.release()
    stream.emit('end')
    session.emit(RECONNECTED)
    await tick()
    assert.equal(streams.length, 1)
  })
})
