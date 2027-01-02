/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:net')
const { test } = require('node:test')
const { Session, event, PofFrame, UncertainMutationError, UnsupportedOperationError } = require('../../lib')
const { Connection } = require('../../lib/internal/extend/connection')
const { FrameReader } = require('../../lib/internal/extend/protocol')

const value = new PofFrame(Buffer.from('1564', 'hex'))
const missing = '07000a004206035b0040'
const read = '07150a0042060157014c080d95b81d154e016b40'
const put = '07050a004206014c080d95b81d154e016b024c021564046140'

// Script a single connection and hold responses until the test can
// distinguish queued cancellation from loss after the peer saw a write.
function options (port) {
  return { transport: 'extend', address: '127.0.0.1:' + port, format: 'pof', plaintext: true }
}

async function connect (t, open = port => Session.connect(options(port))) {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let connections = 0
  server.on('connection', () => { ++connections })
  const incoming = once(server, 'connection')
  const opening = open(server.address().port)
  const [peer] = await incoming
  const stream = peer[Symbol.asyncIterator]()
  const reader = new FrameReader()
  let pending = Buffer.alloc(0)
  const request = async () => {
    for (;;) {
      if (!pending.length) {
        const { value, done } = await stream.next()
        assert.equal(done, false)
        pending = value
      }
      const { body, used } = reader.read(pending)
      pending = pending.subarray(used)
      if (body) return body.toString('hex')
    }
  }
  const send = (...frames) => {
    peer.write(Buffer.concat(frames.map(data => {
      const body = Buffer.from(data, 'hex')
      assert.ok(body.length < 64)
      return Buffer.concat([Buffer.of(body.length), body])
    })))
  }
  let session
  t.after(async () => {
    await session?.close()
    peer.destroy()
    await new Promise(resolve => server.close(resolve))
    assert.equal(connections, 1)
  })
  assert.match(await request(), /^000103004201/)
  const uuid = '0e0000420140'
  // This scripted peer selects the legacy factory for its retained v10 vectors.
  const selection = '065b014e12' + Buffer.from('NamedCacheProtocol').toString('hex') + '410a'
  send('000004004201035702' + uuid + uuid + selection + '40')
  assert.match(await request(), /^000b03004202/)
  send('000c0400420203410940')
  session = await opening
  return { session, peer, request, send }
}

async function accept ({ request, send }) {
  assert.equal(await request(), '090101004203014e047465737440')
  const uri = Buffer.from('channel:7#NamedCacheProtocol')
  send('090001004203034e' + uri.length.toString(16) + uri.toString('hex') + '40')
  assert.equal(await request(), '000d0300420401410740')
  send('000e0400420403410740')
}

async function setup (t) {
  const script = await connect(t, port => Connection.open(port))
  const handle = script.session.channel('test')
  const pending = handle.lookup('k')
  await accept(script)
  assert.equal(await script.request(), '07150a0042050157014c080d95b81d154e016b40')
  script.send('07000a004205035b0040')
  assert.equal(await pending, undefined)
  return { ...script, handle }
}

test('cancel a queued mutation without dispatch, then reuse the same channel', async t => {
  const { handle, request, send } = await setup(t)
  const pending = handle.lookup('k')
  assert.equal(await request(), read)
  const controller = new AbortController()
  const canceled = handle.put('k', () => value, controller.signal)
  controller.abort()
  await assert.rejects(canceled, { name: 'AbortError' })
  send(missing)
  assert.equal(await pending, undefined)
  const again = handle.lookup('k')
  assert.equal(await request(), read.replace('4206', '4207'))
  send(missing.replace('4206', '4207'))
  assert.equal(await again, undefined)
})

test('invalid keys and values fail before dispatch, mutations retain admitted bytes', async t => {
  const { handle, request, send } = await setup(t)
  await assert.rejects(handle.lookup(null), /Missing POF key/)
  await assert.rejects(handle.put('k', () => Buffer.of(0)), TypeError)
  const pending = handle.lookup('k')
  assert.equal(await request(), read)
  const key = Buffer.of(1, 2)
  const queued = handle.put(key, () => value)
  key.fill(0)
  send(missing)
  await pending
  assert.equal(await request(), '07050a004207014c0b0de9b18cb709154c020102024c021564046140')
  send('07000a004207036440')
  await queued
})

for (const mode of ['cancel', 'close', 'lost', 'wrong-id', 'truncated']) {
  test('uncertain mutation on ' + mode + ' after dispatch retires the session without replay', async t => {
    const { peer, request, send, handle, session } = await setup(t)
    const controller = new AbortController()
    const pending = assert.rejects(handle.put('k', () => value, controller.signal), UncertainMutationError)
    assert.equal(await request(), put)
    const bytesBeforeLoss = peer.bytesRead
    const queued = assert.rejects(handle.remove('k'), err => !(err instanceof UncertainMutationError))
    switch (mode) {
      case 'cancel': controller.abort(); break
      case 'close': session.close(); break
      case 'lost': peer.end(); break
      case 'wrong-id': send('07000a004207036440'); break
      case 'truncated': peer.end(Buffer.of(10, 7)); break
    }
    await Promise.all([pending, queued])
    await assert.rejects(handle.lookup('k'))
    assert.equal(peer.bytesRead, bytesBeforeLoss)
  })
}

test('release invalidates operations behind it on every alias', async t => {
  const script = await connect(t)
  const { session, request, send } = script
  const handle = session.getCache('test')
  const alias = session.getMap('test')
  const reading = handle.has('k')
  await accept(script)
  assert.equal(await request(), '07150a0042050157014c080d95b81d154e016b40')
  send('07000a004205035b0040')
  assert.equal(await reading, false)
  assert.equal(handle, alias)
  const released = handle.release()
  const stale = assert.rejects(alias.delete('k'), /released/)
  assert.equal(await request(), '00140300410740')
  await Promise.all([released, stale])
  await alias.release()
})

test('a duplicate cache channel invalidates the connection before acceptance', async t => {
  const { session, request, send, handle } = await setup(t)
  const blocked = assert.rejects(session.channel('another').lookup('k'), /Duplicate Extend channel/)
  assert.match(await request(), /^090101004206/)
  send('090001004206034e1c' + Buffer.from('channel:7#NamedCacheProtocol').toString('hex') + '40')
  await blocked
  await assert.rejects(handle.lookup('k'))
})

test('bounded waiting and close settle outstanding reads without sending a queued write', async t => {
  const { handle, session, request, peer } = await setup(t)
  const pending = assert.rejects(handle.lookup('k'), /closed/)
  assert.equal(await request(), read)
  const queued = Array.from({ length: 16 }, () => assert.rejects(handle.put('k', () => value), /closed/))
  await assert.rejects(handle.remove('k'), /queue full/)
  const received = peer.bytesRead
  const ended = once(peer, 'end')
  peer.resume()
  session.close()
  session.close()
  await Promise.all([pending, ...queued, ended])
  assert.equal(peer.bytesRead, received)
})

test('an earlier caller deadline retires a blocked read and a late reply cannot be reused', async t => {
  const { handle, session, request, send } = await setup(t)
  const pending = assert.rejects(handle.lookup('k', AbortSignal.timeout(250)), { name: 'TimeoutError' })
  assert.equal(await request(), read)
  await pending
  send(missing)
  await assert.rejects(handle.lookup('k'))
})

test('invalid ports and already canceled connects fail before opening a socket', async () => {
  for (const port of [0, -1, 1.5, '127.0.0.1', 65536]) {
    await assert.rejects(Connection.open(port), RangeError)
  }
  await assert.rejects(Connection.open(1, undefined, AbortSignal.abort()), { name: 'AbortError' })
})

test('the Java launcher skips an occupied UDP port before starting the peer', async t => {
  const { ports } = require('./ports.cjs')
  const udp = require('node:dgram').createSocket('udp4')
  udp.bind(0, '127.0.0.1')
  await once(udp, 'listening')
  t.after(() => udp.close())
  const blocked = udp.address().port
  const [proxy, cluster] = await ports(blocked)
  assert.equal(new Set([blocked, proxy, cluster]).size, 3)
})

test('only explicit compatible options can open a native socket', async t => {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let connections = 0
  server.on('connection', socket => { ++connections; socket.destroy() })
  t.after(() => server.close())
  const direct = options(server.address().port)
  assert.throws(() => new Session(direct), /Session.connect/)
  const bad = [
    { transport: 'auto' }, { transport: 'grpc' }, { transport: null },
    { address: 'localhost:18845' }, { address: '127.0.0.1:0' }, { address: '127.0.0.1:65536' },
    { address: '127.0.0.1:018845' }, { address: '192.0.2.1:18845' }, { address: 'coherence:///local' },
    { address: undefined }, { format: 'json' }, { format: undefined }, { plaintext: false }, { plaintext: undefined },
    { tls: { enabled: false } }, { scope: 'tenant' }, { cacheProtocol: 'v0' },
    { channelOptions: {} }, { callOptions: () => ({}) }, { readyTimeoutInMillis: 500 },
    { requestTimeoutInMillis: 0 }, { requestTimeoutInMillis: 10001 }, { requestTimeoutInMillis: NaN },
    { pofTypes: [{}] }, { signal: null }, { typo: 42 }
  ]
  for (const change of bad) {
    await assert.rejects(Session.connect({ ...direct, ...change }), e => e instanceof TypeError || e instanceof RangeError)
  }
  await assert.rejects(Session.connect({ ...direct, signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(connections, 0)
})

test('capabilities report local support and negotiated versions, never readiness', async t => {
  class Record {}
  const types = [{ typeId: 10101, ctor: Record, version: 0, properties: [] }]
  const { session } = await connect(t, port => {
    const config = { ...options(port), pofTypes: types }
    const opening = Session.connect(config)
    config.address = '127.0.0.1:1'
    types[0].version = 7
    return opening
  })
  assert.notEqual(session.address, '127.0.0.1:1')
  assert.equal(session.options.pofTypes[0].version, 0)
  assert.equal(session.transport, 'extend')
  const info = session.capabilities
  assert.equal(info.transport, session.transport)
  assert.equal(info.deployment, 'unknown')
  assert.equal(info.configuredCacheProtocol, undefined)
  assert.deepEqual(info.negotiated, { messaging: 3, cacheService: 1, namedCache: 10 })
  for (const v of [info, info.negotiated, info.operations, session.options, session.options.pofTypes]) {
    assert.equal(Object.isFrozen(v), true)
  }
  assert.ok(info.operations.includes('get'))
  assert.ok(info.operations.includes('ready'))
  assert.equal(session.channel, undefined)
  const cache = session.getCache('test')
  const other = session.getMap('other')
  assert.deepEqual(session.activeCaches, [cache, other])
  assert.deepEqual(session.activeCacheNames, new Set(['test', 'other']))
  const released = []
  session.on(event.MapLifecycleEvent.RELEASED, n => released.push(n))
  session.on(event.SessionLifecycleEvent.CLOSED, () => released.push('closed'))
  await Promise.all([session.close(), session.close()])
  assert.deepEqual(released, ['test', 'other', 'closed'])
  assert.equal(await session.waitUntilClosed(), true)
  assert.equal(session.activeCacheCount, 0)
  assert.ok(cache.released && other.released && !other.destroyed)
  assert.deepEqual(session.capabilities.operations, [])
  assert.equal(session.capabilities.negotiated, undefined)
  assert.throws(() => session.getCache('test'), /closed/)
})

test('unsupported paths, formats and lossy targets fail before cache acquisition', async t => {
  const script = await connect(t)
  const { session, peer, request, send } = script
  const initial = peer.bytesRead
  const cache = session.getCache('test')
  const encoded = cache.encoded()
  for (const name of ['', ' ', '\ud800']) assert.throws(() => session.getCache(name), TypeError)
  const unsupported = UnsupportedOperationError
  assert.throws(() => session.getMap('test', 'json'), unsupported)
  assert.throws(() => cache.on('unknown', () => {}), unsupported)
  for (const method of ['readBundler', 'continuousAggregation',
    'entryPager', 'keyPager', 'valuePager']) {
    assert.throws(() => cache[method](), e => e instanceof unsupported && e.operation === method)
  }
  assert.ok(session.capabilities.operations.includes('getTopic'))
  assert.equal(session.capabilities.negotiatedTopics, undefined)
  await assert.rejects(session.getTopic(''), TypeError)
  for (const method of ['getQueue', 'getDeque']) await assert.rejects(session[method](), unsupported)
  for (const method of ['near', 'encoded.near', 'view', 'keyView', 'extractedView', 'projectedView',
    'writableView', 'listenProjected', 'addMapListener', 'removeMapListener']) {
    assert.ok(session.capabilities.operations.includes(method))
  }
  await assert.rejects(cache.near({ mode: 'unknown' }), TypeError)
  await assert.rejects(encoded.near({ maxEntries: 0 }), RangeError)
  await assert.rejects(cache.addMapListener(new event.MapListener({ priming: true })), /single key/)
  await assert.rejects(cache.removeMapListener({}), TypeError)
  for (const ttl of [-2, 1.5, 2147483648, NaN]) {
    await assert.rejects(cache.set('k', 3, ttl), RangeError)
    await assert.rejects(encoded.set('k', value, ttl), RangeError)
  }
  await assert.rejects(encoded.set('k', Buffer.of(1)), TypeError)
  await assert.rejects(cache.set('k', {}), TypeError)
  await assert.rejects(cache.get(null), /Missing POF key/)
  await assert.rejects(cache.get({ getAssociatedKey: 'other' }), TypeError)
  assert.equal(peer.bytesRead, initial)
  const valid = cache.getOrDefault('k', 42)
  await accept(script)
  assert.equal(await request(), '07150a0042050157014c080d95b81d154e016b40')
  send('07000a004205035b0040')
  assert.equal(await valid, 42)
})

test('cold writes freeze key and value before ensure and return the previous value in one request', async t => {
  const script = await connect(t)
  const { session, request, send } = script
  const cache = session.getCache('test')
  const key = Buffer.of(1, 2)
  const bytes = Buffer.of(3, 4)
  const put = cache.set(key, bytes, 0)
  key.fill(10)
  bytes.fill(11)
  await accept(script)
  assert.equal(await request(), '07050a004205014c0b0de9b18cb709154c020102024c05154c020304046140')
  send('07000a004205034c0315410040')
  assert.equal(await put, 0)
  const remove = cache.delete('k')
  assert.equal(await request(), '07060a004206014c080d95b81d154e016b026140')
  send('07000a004206034c02156440')
  assert.equal(await remove, null)
})

test('failed cache acquisition retires aliases without dispatching the queued writes', async t => {
  const { session, peer, request, send } = await connect(t)
  const cache = session.getCache('test')
  const one = assert.rejects(cache.set('k', null), /peer rejected/)
  const two = assert.rejects(session.getMap('test').delete('k'), /peer rejected/)
  assert.equal(await request(), '090101004203014e047465737440')
  const sent = peer.bytesRead
  send('0900010042030161036440')
  await Promise.all([one, two])
  assert.equal(await session.waitUntilClosed(), true)
  assert.equal(cache.released, true)
  assert.equal(session.activeCacheCount, 0)
  assert.equal(peer.bytesRead, sent)
})

test('an unconfirmed public write closes the session and is never replayed', async t => {
  const script = await connect(t)
  const { session, peer, request } = script
  const cache = session.getMap('test')
  const pending = assert.rejects(cache.set('k', null), UncertainMutationError)
  await accept(script)
  assert.equal(await request(), put.replace('4206', '4205'))
  peer.end()
  await pending
  assert.equal(await session.waitUntilClosed(), true)
  assert.equal(cache.active, false)
  assert.equal(cache.destroyed, false)
})

test('default and explicit gRPC use their own channel alongside a live Extend connection', async t => {
  const grpc = require('@grpc/grpc-js')
  const { NamedCacheServiceService } = require('../../lib/grpc/services_grpc_pb')
  const { OptionalValue, MapListenerResponse, MapListenerSubscribedResponse } = require('../../lib/grpc/messages_pb')
  const server = new grpc.Server()
  const requests = []
  server.addService(NamedCacheServiceService, {
    events (call) {
      call.on('data', init => {
        call.write(new MapListenerResponse().setSubscribed(new MapListenerSubscribedResponse().setUid(init.getUid())))
      })
      call.on('end', () => call.end())
    },
    get ({ request }, callback) {
      requests.push([request.getCache(), request.getFormat()])
      callback(null, new OptionalValue().setPresent(true).setValue(Buffer.of(21, 65, 42)))
    }
  })
  const address = await new Promise((resolve, reject) =>
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(),
      (err, port) => err ? reject(err) : resolve('127.0.0.1:' + port)))
  t.after(() => server.forceShutdown())
  const legacy = new Session({ address })
  const explicit = await Session.connect({ transport: 'grpc', address, format: 'pof' })
  const defaults = await Session.connect()
  t.after(() => Promise.all([legacy.close(), explicit.close(), defaults.close()]))
  assert.equal(defaults.transport, 'grpc')
  assert.equal(defaults.options.format, 'json')
  assert.equal(legacy.transport, 'grpc')
  assert.equal(legacy.capabilities.configuredCacheProtocol, 'v0')
  assert.equal(explicit.capabilities.negotiated, undefined)
  const script = await connect(t)
  const { session, request, send } = script
  const pending = session.getMap('test').getOrDefault('k', 7)
  await accept(script)
  assert.equal(await request(), '07150a0042050157014c080d95b81d154e016b40')
  assert.equal(await legacy.getCache('test', 'pof').get('k'), 42)
  await legacy.close()
  send('07000a004205035b0040')
  assert.equal(await pending, 7)
  await session.close()
  assert.equal(await explicit.getMap('test').get('k'), 42)
  assert.deepEqual(requests, [['test', 'pof'], ['test', 'pof']])
  const v1 = await Session.connect({ transport: 'grpc', address, cacheProtocol: 'v1' })
  assert.equal(v1.capabilities.configuredCacheProtocol, 'v1')
  await v1.close()
  assert.deepEqual(v1.capabilities.operations, [])
})

test('reacquisition survives stale release and a recycled channel id', async t => {
  const script = await connect(t)
  const { session, request, send } = script
  const old = session.getCache('test')
  const encoded = old.encoded()
  const first = old.get('k')
  await accept(script)
  assert.equal(await request(), '07150a0042050157014c080d95b81d154e016b40')
  send('07000a004205035b0040')
  assert.equal(await first, null)
  const releasing = old.release()
  assert.equal(await request(), '00140300410740')
  await releasing
  const fresh = session.getMap('test')
  assert.notEqual(old, fresh)
  const reading = fresh.get('k')
  assert.equal(await request(), '090101004206014e047465737440')
  send('090001004206034e1c' + Buffer.from('channel:7#NamedCacheProtocol').toString('hex') + '40')
  assert.equal(await request(), '000d0300420701410740')
  send('000e0400420703410740')
  assert.equal(await request(), '07150a0042080157014c080d95b81d154e016b40')
  send('07000a004208035b0040')
  await reading
  await assert.rejects(encoded.get('k'), /released/)
  await old.release()
  assert.equal(fresh, session.getCache('test'))
  const next = fresh.has('k')
  assert.equal(await request(), '07150a0042090157014c080d95b81d154e016b40')
  send('07000a004209035b0040')
  assert.equal(await next, false)
})

test('a rejected native handshake is terminal and never falls back to gRPC', async t => {
  let attempts = 0
  const server = createServer(socket => {
    ++attempts
    socket.once('data', () => socket.end(Buffer.from('0b0000040042010161036440', 'hex')))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  await assert.rejects(Session.connect(options(server.address().port)), /peer rejected/)
  assert.equal(attempts, 1)
})

test('the public request timeout covers a held response and settles all handles', async t => {
  const script = await connect(t, port => Session.connect({ ...options(port), requestTimeoutInMillis: 500 }))
  const { session, request, peer } = script
  const cache = session.getCache('test')
  const pending = assert.rejects(cache.set('k', null), UncertainMutationError)
  await accept(script)
  assert.equal(await request(), put.replace('4206', '4205'))
  const ended = once(peer, 'end')
  peer.resume()
  const queued = assert.rejects(cache.delete('k'), e => !(e instanceof UncertainMutationError))
  await Promise.all([pending, queued, ended])
  assert.ok(cache.released)
  assert.equal(await session.waitUntilClosed(), true)
})

const closeSeven = '001404004107016440'
const truncateSeven = '070d0a004100026403640464076140'

for (const action of ['release', 'destroy']) {
  test('late notification after ' + action + ' stays on its retired channel until reuse', async t => {
    const script = await connect(t)
    const { session, request, send } = script
    const old = session.getCache('test')
    const initial = old.get('k')
    await accept(script)
    assert.equal(await request(), '07150a0042050157014c080d95b81d154e016b40')
    send('07000a004205035b0040')
    await initial
    const retiring = old[action]()
    assert.equal(await request(), '00140300410740')
    const destroy = action === 'destroy'
    if (destroy) {
      assert.equal(await request(), '090201004206014e047465737440')
      send('090001004206034a0140')
    }
    await retiring
    assert.equal(old.destroyed, destroy)
    const fresh = session.getCache('next')
    const notices = []
    fresh.on(event.MapLifecycleEvent.TRUNCATED, name => notices.push(name))
    const result = fresh.has('k')
    const sequence = destroy ? 7 : 6
    assert.equal(await request(), '09010100420' + sequence + '014e046e65787440')
    send(destroy ? closeSeven : truncateSeven,
      '09000100420' + sequence + '034e1c' + Buffer.from('channel:7#NamedCacheProtocol').toString('hex') + '40')
    assert.equal(await request(), '000d0300420' + (sequence + 1) + '01410740')
    // A fresh notification can follow the acceptance in the same TCP chunk.
    send('000e0400420' + (sequence + 1) + '03410740', truncateSeven)
    assert.equal(await request(), '07150a00420' + (sequence + 2) + '0157014c080d95b81d154e016b40')
    send('07000a00420' + (sequence + 2) + '035b0040')
    assert.equal(await result, false)
    assert.deepEqual(notices, ['next'])
    assert.equal(fresh.active, true)
    assert.equal(session.closed, false)
  })
}

test('a close on a never-issued channel still fails the pending request', async t => {
  const { session, request, send } = await connect(t)
  const pending = assert.rejects(session.getCache('test').has('k'), /Unknown Extend lifecycle channel/)
  await request()
  send(closeSeven)
  await pending
  assert.equal(session.closed, true)
})

test('a second reply in one chunk cannot complete an operation successfully', async t => {
  const { session, handle, request, send } = await setup(t)
  const pending = assert.rejects(handle.lookup('k'), /Unexpected Extend message/)
  assert.equal(await request(), read)
  send(missing, missing)
  await pending
  assert.equal(session.stopped.aborted, true)
})

const subscribeKey = '070b0a004205014c080d95b81d154e016b026140'
const firstAck = '07000a004205036440'
const updateKey = '070d0a004102024c04154e016b034c03154101044c0315410040'
const row = '07000a004206035b014c04154e016b4c0315410140'

test('subscribe ACK and the first entry may share a TCP chunk', async t => {
  const script = await connect(t)
  const cache = script.session.getCache('test')
  const listener = new event.MapListener()
  const result = once(listener, 'update', { signal: AbortSignal.timeout(1500) })
  const adding = cache.addMapListener(listener, 'k')
  await accept(script)
  assert.equal(await script.request(), subscribeKey)
  script.send(firstAck, updateKey)
  await adding
  const [entry] = await result
  assert.equal(entry.source, cache)
  assert.deepEqual([entry.key, entry.oldValue, entry.newValue], ['k', 0, 1])
  const removing = cache.removeMapListener(listener, 'k')
  assert.equal(await script.request(), '070b0a004206014c080d95b81d154e016b40')
  script.send('07000a004206036440')
  await removing
})

test('present fill waits for its ACK and an event beside the reply fences admission', async t => {
  const script = await connect(t)
  const near = await script.session.getCache('test').near({ mode: 'present' })
  const pending = near.get('k')
  await accept(script)
  assert.equal(await script.request(), subscribeKey.replace('026140', '0261036140'))
  assert.equal(near.stats.residentEntries, 0)
  script.send(firstAck)
  assert.match(await script.request(), /^07150a004206/)
  script.send(row, updateKey)
  assert.equal(await pending, 1)
  assert.equal(near.stats.residentEntries, 0)
  assert.match(await script.request(), /^070b0a004207/)
  script.send('07000a004207036440')
  await near.close()
})

test('a gap revokes near hits before disconnect callbacks and suppresses retired owners', async t => {
  const script = await connect(t, port => Session.connect({ ...options(port), reconnect: true }))
  const { session, request, send } = script
  const cache = session.getCache('test')
  const opening = cache.near()
  await accept(script)
  assert.match(await request(), /^070c0a004205/)
  send(firstAck)
  const near = await opening
  const fill = near.get('k')
  assert.match(await request(), /^07150a004206/)
  send(row)
  assert.equal(await fill, 1)
  assert.equal(near.stats.residentEntries, 1)
  const listener = new event.MapListener()
  const events = []
  listener.on('update', () => events.push('stale'))
  const added = cache.addMapListener(listener, 'k')
  assert.equal(await request(), subscribeKey.replace('4205', '4207'))
  send('07000a004207036440')
  await added
  const lost = once(session, event.SessionLifecycleEvent.DISCONNECTED)
  session.once(event.SessionLifecycleEvent.DISCONNECTED, () => events.push(near.stats.residentEntries))
  // NoStorageMembers has no positive restore notice on NamedCache 10.
  send(updateKey, '07380a40')
  await lost
  await cache.removeMapListener(listener, 'k')
  await near.close()
  assert.deepEqual(events, [0])
  assert.equal(session.closed, false)
  assert.equal(cache.active, true)
})

test('close alongside a reply withdraws the front without admitting an old response', async t => {
  const script = await connect(t)
  const { session, request, send } = script
  const cache = session.getCache('test')
  const opening = cache.near()
  await accept(script)
  await request()
  send(firstAck)
  const near = await opening
  const pending = assert.rejects(near.get('k'), /closed/)
  await request()
  send(row, closeSeven)
  await pending
  assert.equal(near.closed, true)
  assert.equal(near.stats.residentEntries, 0)
  assert.equal(cache.released, true)
  assert.equal(session.closed, false)
})

test('abort during a front registration drains the ACK without retiring the session', async t => {
  const script = await connect(t)
  const { session, request, send } = script
  const cache = session.getCache('test')
  const abort = new AbortController()
  const opening = assert.rejects(cache.near({ signal: abort.signal }), { name: 'AbortError' })
  await accept(script)
  assert.match(await request(), /^070c0a004205/)
  abort.abort()
  await opening
  send(firstAck)
  assert.match(await request(), /^070c0a004206/)
  send('07000a004206036440')
  const result = cache.has('k')
  assert.equal(await request(), read.replace('4206', '4207'))
  send(missing.replace('4206', '4207'))
  assert.equal(await result, false)
})

test('cancel a queued listener and keep the acknowledged owner alone', async t => {
  const script = await connect(t)
  const { session, request, send } = script
  const cache = session.getCache('test')
  const listener = new event.MapListener()
  const initial = cache.addMapListener(listener, 'k')
  await accept(script)
  assert.equal(await request(), subscribeKey)
  const abort = new AbortController()
  const adding = cache.addMapListener(new event.MapListener(), 'k', false, abort.signal)
  abort.abort()
  await assert.rejects(adding, { name: 'AbortError' })
  send(firstAck)
  await initial
  const removal = cache.removeMapListener(listener, 'k')
  assert.equal(await request(), '070b0a004206014c080d95b81d154e016b40')
  send('07000a004206036440')
  await removal
})

test('a reset callback cannot see stale hits on another cache in the same session', async t => {
  const script = await connect(t, port => Session.connect({ ...options(port), reconnect: true }))
  const { session, request, send } = script
  const first = session.getCache('test')
  const listener = new event.MapListener()
  const adding = first.addMapListener(listener, 'k')
  await accept(script)
  assert.equal(await request(), subscribeKey)
  send(firstAck)
  await adding
  const other = session.getCache('other')
  const opening = other.near()
  assert.match(await request(), /^090101004206/)
  const uri = Buffer.from('channel:8#NamedCacheProtocol')
  send('090001004206034e' + uri.length.toString(16) + uri.toString('hex') + '40')
  assert.equal(await request(), '000d0300420701410840')
  send('000e0400420703410840')
  assert.match(await request(), /^080c0a004208/)
  send('08000a004208036440')
  const front = await opening
  const fill = front.get('k')
  assert.match(await request(), /^08150a004209/)
  send(row.replace('07000a004206', '08000a004209'))
  assert.equal(await fill, 1)
  assert.equal(front.stats.residentEntries, 1)
  const observations = []
  listener.once(event.ListenerLifecycleEvent.RESET, () => observations.push(front.stats.residentEntries))
  const lost = once(session, event.SessionLifecycleEvent.DISCONNECTED)
  send('07380a40')
  await lost
  await first.removeMapListener(listener, 'k')
  await front.close()
  assert.deepEqual(observations, [0])
})
