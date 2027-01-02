/*
 * Copyright (c) 2026, 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { afterEach, describe, it } = require('mocha')
const grpc = require('@grpc/grpc-js')
const { Session, event, Processors, Extractors, Aggregators, Filters, pof } = require('../lib')
const { bindings, pack, unpack } = require('../lib/v1/protocol')

const ns = 'coherence.cache.v1.'
const bytes = value => pack('google.protobuf.BytesValue', { value })
const int = value => pack('google.protobuf.Int32Value', { value })
const finish = ({ call, id }) => call.write({ id, complete: {} })
const reject = ({ call, id }) => call.write({ id, error: { message: 'denied' } })

function send ({ call, id }, message, cacheId = 17, type = 'Message') {
  call.write({ id, message: pack(ns + 'NamedCacheResponse', { type, cacheId, message }) })
}

function success (rpc, message, cacheId) {
  send(rpc, message, cacheId)
  finish(rpc)
}

describe('CacheService protocol 1', function () {
  this.timeout(6000)
  let server, session, cache, listener, received, open

  async function start (respond, options, handshake, ensure) {
    received = []
    open = []
    server = new grpc.Server()
    server.addService(bindings()['coherence.proxy.v1.ProxyService'], {
      subChannel (call) {
        call.on('data', request => {
          const rpc = { call, id: request.id }
          if (request.init) {
            open.push(request.init)
            if (handshake) return handshake(rpc)
            return call.write({ id: rpc.id, init: { protocolVersion: 1 } })
          }
          const { type, cacheId, message } = unpack(ns + 'NamedCacheRequest', request.message)
          if (type === 'EnsureCache') {
            assert.equal(unpack(ns + 'EnsureCacheRequest', message).cache, 'orders')
            if (listener && ensure) return ensure(rpc)
            if (!listener) listener = call
            return success(rpc)
          }
          assert.equal(cacheId, 17)
          received.push(type)
          respond({ ...rpc, type, message })
        })
      }
    })
    const port = await new Promise((resolve, reject) => server.bindAsync(
      '127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, port) => e ? reject(e) : resolve(port)))
    session = new Session({
      address: '127.0.0.1:' + port, tls: { enabled: false }, scope: 'tenant',
      cacheProtocol: 'v1', requestTimeoutInMillis: 2000, ...options
    })
    cache = session.getCache('orders')
    if (!handshake) await cache.mapEventsHandler.ensureStream()
  }

  afterEach(async () => {
    await session?.close()
    server?.forceShutdown()
    server = session = listener = undefined
  })

  it('rejects final event masks before a v1 registration or removal reaches the wire', async () => {
    const selectors = []
    await start(rpc => {
      assert.equal(rpc.type, 'MapListener')
      selectors.push(unpack(ns + 'MapListenerRequest', rpc.message))
      finish(rpc)
    })
    const user = new event.MapListener()
    const target = Filters.event(Filters.always())
    for (const mask of [0, 64, -1, 1.5]) {
      target.toJSON = () => ({ '@class': 'filter.MapEventFilter', mask })
      await assert.rejects(cache.addMapListener(user, target), /event mask/)
      await assert.rejects(cache.removeMapListener(user, target), /event mask/)
    }
    assert.deepEqual(received, [])
    assert.equal(cache.mapEventsHandler.groups.size, 0)
    target.toJSON = () => ({ '@class': 'filter.CacheEventFilter', mask: 63, syntheticMask: 3 })
    await cache.addMapListener(user, target)
    await cache.removeMapListener(user, target)
    assert.deepEqual(selectors.map(s => s.subscribe), [true, false])
    assert.deepEqual(selectors[0].keyOrFilter.filter, selectors[1].keyOrFilter.filter)
    assert.equal(cache.mapEventsHandler.groups.size, 0)
    assert.equal(cache.mapEventsHandler.routes.size, 0)
  })

  for (const before of [true, false]) {
    it('keeps targeted priming private until Complete with event ' + (before ? 'before' : 'after'), async () => {
      let held, request
      const waiting = Promise.withResolvers()
      await start(rpc => {
        assert.equal(rpc.type, 'MapListener')
        const change = unpack(ns + 'MapListenerRequest', rpc.message)
        if (!change.priming) return finish(rpc)
        assert.equal(change.lite, false)
        assert.notEqual(rpc.call, listener)
        held = rpc; request = change
        if (before) prime()
        else finish(rpc)
        waiting.resolve()
      })
      const codec = cache.getSerializer(), values = []
      function prime () {
        const change = pack(ns + 'MapEventMessage', {
          id: 2, key: codec.serialize('k'), newValue: codec.serialize(41), priming: true, synthetic: true
        })
        send({ ...held, id: 0 }, change, 18, 'MapEvent') // foreign cache cannot provide the refresh
        send({ ...held, id: 0 }, change, 17, 'MapEvent')
      }
      const user = new event.MapListener({ priming: true, primingMode: 'listener' })
      user.on(event.MapEventType.UPDATE, change => values.push(change.newValue))
      const added = cache.addMapListener(user, 'k', true)
      await waiting.promise
      assert.deepEqual(request.keyOrFilter.key, codec.serialize('k'))
      assert.deepEqual(values, [])
      if (before) finish(held)
      else prime()
      await added
      assert.deepEqual(values, [41])
      await cache.removeMapListener(user, 'k')
    })
  }

  it('accepts only completed typed empty JSON numeric scalars as null', async () => {
    let answer
    await start(rpc => {
      if (rpc.type === 'Size') return success(rpc, int(1))
      assert.equal(rpc.type, 'Aggregate')
      answer(rpc)
    }, { format: 'json' })
    const scalar = Aggregators.priority(Aggregators.longMin(Extractors.identity()))
    const empty = bytes(Buffer.alloc(0))
    const first = new Promise(resolve => {
      answer = rpc => { send(rpc, empty); resolve(rpc) }
    })
    let delivered = false
    const pending = cache.aggregate(scalar).then(() => { delivered = true })
    const held = await first
    assert.equal(await cache.size, 1)
    assert.equal(delivered, false)
    reject(held)
    await assert.rejects(pending, /denied/)
    answer = rpc => success(rpc, empty)
    assert.equal(await cache.aggregate(scalar), null)
    await assert.rejects(cache.aggregate(scalar.andThen(Aggregators.count())), /Invalid JSON aggregation/)
    answer = finish
    await assert.rejects(cache.aggregate(scalar), /Expected v1 payload google\.protobuf\.BytesValue/)
    answer = rpc => success(rpc, int(7))
    await assert.rejects(cache.aggregate(scalar), /Expected v1 payload google\.protobuf\.BytesValue/)
    answer = rpc => success(rpc, bytes(cache.getSerializer().serialize(7)))
    assert.equal(await cache.aggregate(scalar), 7n)
  })

  for (const format of ['json', 'pof']) {
    it('checks final aggregate scope and waits for Complete on ' + format, async () => {
      let answer
      await start(rpc => {
        if (rpc.type === 'Size') return success(rpc, int(1))
        assert.equal(rpc.type, 'Aggregate')
        answer(rpc)
      }, { format })
      const codec = cache.getSerializer()
      const map = pairs => format === 'json'
        ? { '@class': 'util.LiteMap', entries: pairs.map(([key, value]) => ({ key, value })) }
        : new Map(pairs)
      const reduce = Aggregators.reduce(Extractors.identity())
      const group = Aggregators.groupBy(Extractors.identity(), Aggregators.priority(reduce))
      const agent = format === 'json' ? { toJSON: () => group } : group
      const one = map([['one', null]])
      const valid = map([[null, one]])
      for (const [result, error] of [
        [map([[1, one], [2, one]]), /Duplicate reducer/],
        [map([[1, map([['other', 7]])]]), /Unexpected reducer/]
      ]) {
        answer = rpc => success(rpc, bytes(codec.serialize(result)))
        await assert.rejects(cache.aggregate(['one'], agent), error)
        assert.equal(await cache.size, 1)
      }
      const first = new Promise(resolve => {
        answer = rpc => { send(rpc, bytes(codec.serialize(valid))); resolve(rpc) }
      })
      let delivered = false
      const pending = cache.aggregate(['one'], agent).then(() => { delivered = true })
      const held = await first
      assert.equal(await cache.size, 1)
      assert.equal(delivered, false)
      reject(held)
      await assert.rejects(pending, /denied/)
      answer = rpc => success(rpc, bytes(codec.serialize(valid)))
      assert.deepEqual(await cache.aggregate(['one'], agent), format === 'json' ? valid.entries : valid)
    })

    it('preserves empty aggregate keys and completes empty processors locally on ' + format, async () => {
      const selections = []
      await start(rpc => {
        assert.equal(rpc.type, 'Aggregate')
        const request = unpack(ns + 'ExecuteRequest', rpc.message)
        selections.push(request.keys)
        success(rpc, bytes(cache.getSerializer().serialize(0)))
      }, { format })
      assert.equal((await cache.invokeAll([], Processors.nop())).size, 0)
      assert.deepEqual(received, [])
      assert.equal(await cache.aggregate([], Aggregators.count()), 0)
      assert.equal(await cache.aggregate(Aggregators.count()), 0)
      assert.equal(await cache.aggregate(['one'], Aggregators.count()), 0)
      assert.deepEqual(selections[0].keys.values, [])
      assert.equal(selections[0].filter, undefined)
      const codec = cache.getSerializer()
      const always = format === 'pof' ? codec.serializeControl('filter', Filters.always()) : codec.serialize(Filters.always())
      assert.deepEqual(selections[1].filter, always)
      assert.deepEqual(selections[2].keys.values, [cache.getSerializer().serialize('one')])
    })
  }

  for (const format of ['json', 'pof']) {
    it('validates composite reply structure at a matching terminal on ' + format, async () => {
      let respond
      await start(rpc => {
        if (rpc.type === 'Size') return success(rpc, int(2))
        assert.equal(rpc.type, 'Invoke')
        const request = unpack(ns + 'ExecuteRequest', rpc.message)
        respond(rpc, request.keys)
      }, { format })
      const codec = cache.getSerializer()
      const frame = value => codec.serialize(format === 'pof' && Array.isArray(value) ? new pof.ObjectArray(value) : value)
      const row = (key, value) => pack('coherence.common.v1.BinaryKeyAndValue', { key, value: frame(value) })
      const chain = Processors.nop().andThen(Processors.extract())
      for (const invalid of [null, 7, [], [true], [true, 7, null]]) {
        respond = (rpc, keys) => success(rpc, row(keys.key, invalid))
        await assert.rejects(cache.invoke('one', chain), /composite processor result/)
        assert.equal(await cache.size, 2)
      }
      let settled = false
      const unaryReply = new Promise(resolve => {
        respond = (rpc, keys) => { send(rpc, row(keys.key, [true, 7])); resolve(rpc) }
      })
      const pending = cache.invoke('one', chain).then(value => { settled = true; return value })
      const held = await unaryReply
      assert.equal(settled, false)
      assert.equal(await cache.size, 2)
      reject(held)
      await assert.rejects(pending, /denied/)
      settled = false
      const bulkReply = new Promise(resolve => {
        respond = (rpc, keys) => {
          send(rpc, row(keys.keys.values[0], [true, 7]))
          send(rpc, row(keys.keys.values[1], [true]))
          resolve(rpc)
        }
      })
      const rejected = assert.rejects(cache.invokeAll(['one', 'other'], chain), /composite processor result/)
        .then(() => { settled = true })
      const heldBulk = await bulkReply
      assert.equal(await cache.size, 2)
      assert.equal(settled, false)
      finish(heldBulk)
      await rejected
      respond = (rpc, keys) => success(rpc, row(keys.key, [true, null]))
      assert.deepEqual(await cache.invoke('one', chain), [true, null])
      assert.equal(await cache.size, 2)
    })
  }

  it('retains v0 as the default and rejects unknown choices', async () => {
    assert.throws(() => new Session({ cacheProtocol: 'automatic' }), /cacheProtocol/)
    session = new Session({ tls: { enabled: false } })
    assert.equal(session.options.cacheProtocol, 'v0')
    session.options.cacheProtocol = 'v1'
    assert.equal(session.options.cacheProtocol, 'v0')
  })

  for (const selected of [0, 2]) {
    it('refuses a different negotiated version ' + selected, async () => {
      await start(assert.fail, {}, ({ call, id }) => call.write({ id, init: { protocolVersion: selected } }))
      await assert.rejects(cache.size, /Invalid CacheService v1 Init/)
      assert.deepEqual(received, [])
    })
  }

  it('propagates an unsupported service without trying v0', async () => {
    await start(assert.fail, {}, ({ call }) =>
      call.emit('error', { code: grpc.status.UNIMPLEMENTED, details: 'service unavailable' }))
    await assert.rejects(cache.size, { code: grpc.status.UNIMPLEMENTED, details: 'service unavailable' })
  })

  it('requires one assigned ID with no payload and allows a fresh ensure after rejection', async () => {
    const scripts = [
      finish, r => success(r, undefined, 0), r => success(r, int(3)), reject, r => success(r)
    ]
    await start(r => success(r, int(1)), {}, undefined, r => scripts.shift()(r))
    for (const failure of [/Invalid EnsureCache/, /Invalid EnsureCache/, /Invalid EnsureCache/, /denied/]) {
      await assert.rejects(cache.size, failure)
    }
    assert.equal(await cache.size, 1)
    assert.deepEqual(received, ['Size'])
  })

  it('an expired mutation cannot escape a held EnsureCache or cancel a shared reader', async () => {
    const held = Promise.withResolvers()
    let deadline = Infinity
    await start(r => success(r, int(2)), { callOptions: () => ({ deadline }) }, undefined, held.resolve)
    const size = cache.size
    const ensure = await held.promise
    deadline = Date.now() + 50
    await assert.rejects(cache.set('k', 42), /deadline/)
    success(ensure)
    assert.equal(await size, 2)
    assert.deepEqual(received, ['Size'])
  })

  it('withdraws an unsent Destroy on release', async () => {
    const held = Promise.withResolvers()
    await start(assert.fail, {}, undefined, held.resolve)
    const closed = assert.rejects(cache.destroy(), /closed/i)
    await held.promise
    await cache.release()
    await closed
    assert.deepEqual(received, [])
  })

  it('correlates interleaved calls and waits for the matching terminal, including after a value', async () => {
    let held
    await start(rpc => {
      if (!held) {
        held = rpc
        send(rpc, int(3))
      } else {
        assert.notEqual(rpc.id, held.id)
        assert.equal(rpc.call, held.call)
        success(rpc, int(7), 0) // Java can omit cacheId
        reject(held)
      }
    }, { format: 'pof' })
    const [a, b] = await Promise.allSettled([cache.size, cache.size])
    assert.match(a.reason.message, /denied/)
    assert.equal(b.value, 7)
    assert.equal(open.length, 2)
    for (const init of open) {
      assert.deepEqual([init.scope, init.format, init.protocol, init.protocolVersion, init.supportedProtocolVersion],
        ['tenant', 'pof', 'CacheService', 1, 1])
    }
  })

  it('rejects malformed replies per request without poisoning siblings', async () => {
    const scripts = [
      finish, r => success(r, int(3), 18), r => success(r, bytes(Buffer.alloc(0))),
      r => { send(r, int(1)); success(r, int(2)) },
      r => send(r, undefined, 17, 'Truncated'), r => success(r, int(2)),
      r => success(r, pack('coherence.common.v1.BinaryKeyAndValue', { key: cache.getSerializer().serialize('b') })),
      r => success(r, int(5))
    ]
    await start(rpc => scripts.shift()(rpc))
    for (const why of [/Int32Value/, /proxy ID/, /Int32Value/, /Multiple replies/, /Unexpected/]) {
      await assert.rejects(cache.size, why)
    }
    await assert.rejects(cache.clear(), /without a payload/)
    await assert.rejects(cache.invoke('a', Processors.extract(Extractors.identity())), /Invoke key/)
    assert.equal(await cache.size, 5)
    assert.equal(open.length, 2)
  })

  it('drains earlier rows before Error, and stops a failed page despite its cookie', async () => {
    await start(rpc => {
      if (rpc.type === 'Size') return success(rpc, int(8))
      if (rpc.type === 'PageOfEntries') return finish(rpc)
      if (rpc.type === 'PageOfKeys') send(rpc, bytes(Buffer.of(1)))
      send(rpc, bytes(cache.getSerializer().serialize('one')))
      send(rpc, bytes(cache.getSerializer().serialize('two')))
      reject(rpc)
    })
    for (const rows of [cache.streamValues(), cache.pagedKeys()]) {
      assert.equal((await rows.next()).value, 'one')
      assert.equal((await rows.next()).value, 'two')
      await assert.rejects(rows.next(), /denied/)
      assert.ok((await rows.next()).done)
    }
    await assert.rejects(cache.pagedValues().next(), /Missing query page header/)
    assert.equal(await cache.size, 8)
    assert.deepEqual(received, ['QueryValues', 'PageOfKeys', 'PageOfEntries', 'Size'])
  })

  it('drops late page rows and prevents continuations on explicit close and abort', async () => {
    const held = []
    await start(rpc => {
      if (rpc.type === 'Size') return success(rpc, int(9))
      held.push(rpc)
      send(rpc, bytes(Buffer.of(1)))
      send(rpc, bytes(cache.getSerializer().serialize('key')))
    })
    for (const close of [true, false]) {
      const controller = new AbortController()
      const rows = cache.pagedKeys(controller.signal)
      assert.equal((await rows.next()).value, 'key')
      const pending = rows.next()
      if (close) {
        await rows.close()
        assert.ok((await pending).done)
      } else {
        controller.abort(new Error('stopped'))
        await assert.rejects(pending, /stopped/)
      }
      success(held.shift(), bytes(Buffer.of(99)))
      assert.equal(await cache.size, 9)
    }
    assert.deepEqual(received, ['PageOfKeys', 'Size', 'PageOfKeys', 'Size'])
    assert.equal(open.length, 2)
  })

  it('guards expiry and expired deadlines before dispatch, retires lost mutations without replay', async () => {
    let deadline = Infinity
    await start(rpc => {
      if (rpc.type === 'Put') rpc.call.end()
      else success(rpc, int(4))
    }, { callOptions: () => ({ deadline }) })
    await assert.rejects(cache.setIfAbsent('a', 1, 1), /expiry/)
    await assert.rejects(cache.setIfAbsent('a', 1, -1), /expiry/)
    const request = cache.requestFactory.putAll(new Map([['a', 1]]))
    for (const ttl of [-1, 1000]) {
      request.setTtl(ttl)
      assert.throws(() => cache.client.putAll(request, new grpc.Metadata(), {}, assert.fail), /expiry/)
    }
    deadline = Date.now() - 1
    await assert.rejects(cache.set('late', 42), /deadline/)
    deadline = Date.now() + 3000
    await assert.rejects(cache.set('k', 42), /stream ended/)
    assert.equal(await cache.size, 4)
    assert.deepEqual(received, ['Put', 'Size'])
    assert.equal(open.length, 3)
  })

  it('an early Destroyed retires the handle without acknowledging Destroy', async () => {
    const pending = Promise.withResolvers()
    await start(rpc => {
      pending.resolve(rpc)
      send({ call: listener, id: '0' }, undefined, 17, 'Destroyed')
    })
    const destroyed = once(cache, event.MapLifecycleEvent.DESTROYED)
    const result = cache.destroy()
    await destroyed
    assert.ok(cache.destroyed)
    reject(await pending.promise)
    await assert.rejects(result, /denied/)
    assert.deepEqual(received, ['Destroy'])
  })

  it('retires the old data namespace on connection loss before reusing the cache', async () => {
    await start(rpc => success(rpc, int(4)))
    assert.equal(await cache.size, 4)
    const previous = cache.client.data
    session.emit(event.SessionLifecycleEvent.DISCONNECTED)
    assert.equal(previous.closed, true)
    await assert.rejects(previous.execute('Put', undefined, {}), /disconnected/)
    assert.equal(await cache.size, 4)
    assert.notEqual(cache.client.data, previous)
    assert.deepEqual(received, ['Size', 'Size'])
  })

  it('releasing a handle retires pending reads while the session stays reusable', async () => {
    const waiting = Promise.withResolvers()
    await start(rpc => {
      if (received.length === 1) waiting.resolve()
      else success(rpc, int(8))
    })
    const size = cache.size
    await waiting.promise
    const failed = assert.rejects(size, /closed/)
    await cache.release()
    await failed
    assert.equal(await session.getMap('orders').size, 8)
  })
})
