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
const { Session, event, ExtendProxyNotFoundError, UncertainMutationError } = require('../../lib')
const { PofSerializer } = require('../../lib/pof')
const p = require('../../lib/internal/extend/protocol')
const { route, checked } = require('../../lib/internal/extend/route')
const wire = new PofSerializer()
const int = value => ({ type: 'Integer', value })
const str = value => ({ type: 'String', value })
const long = value => ({ type: 'Long', value: BigInt(value) })
const pair = (port, host = '127.0.0.1') => ({ type: 'Object[]', value: [str(host), int(port)] })
const yes = { type: 'Compact', value: true }
const record = (typeId, fields, version = 0) => ({ type: 'UserType', typeId, version, fields })
const uuid = record(14, [[0, long(1)]])
const uuids = { type: 'Object[]', value: [uuid, uuid] }
const options = { format: 'pof', transport: 'extend', plaintext: true, address: '127.0.0.1:1234' }
const secure = { transport: 'extend', format: 'pof', tls: { serverName: 'fixed.test' }, address: 'server.test:1234' }
const label = port => '127.0.0.1:' + port

function response (ch, id, fields, type = 0, version = 4) {
  return Buffer.concat([Buffer.of(ch), wire.serializeRaw(record(type, [[0, long(id)], ...fields], version))])
}

function redirect (targets) {
  const failure = record(3, [
    [0, str('com.tangosol.net.messaging.ConnectionException')], [1, str('private remote message')],
    [2, { type: 'UniformCollection', elementType: 'String', value: [str('private stack')] }],
    [3, { type: 'null' }]
  ])
  return [[1, yes], [3, failure], [10, yes], [11, { type: 'List', value: targets }]]
}

function fields (request) {
  const bytes = new p.FrameReader().push(request.bytes)
  return new Map(wire.deserializeRaw(bytes.subarray(1)).fields)
}

test('own identity bytes and scope a typed lookup exactly once, without discovery credentials', () => {
  const token = Buffer.from('proxy-only')
  const cfg = route({ ...secure, address: 'coherence:///host:7574/cluster', proxy: 'Proxy', scope: 'tenant', identityToken: token })
  token.fill(0)
  const ns = p.openConnection(1n, cfg, true)
  const control = fields(ns)
  assert.equal(control.get(7).value, 'NameService')
  assert.equal(control.get(6).value, 'cluster')
  assert.deepEqual(control.get(3).value.map(([k, v]) => [k.value, v.value]), [
    ['MessagingProtocol', [3, 3]], ['NameServiceProtocol', [1, 1]]
  ])
  assert.equal(fields(p.openDirectory(2n)).get(2).value, 'NameService')
  assert.equal(cfg.service, 'tenant:Proxy')
  assert.equal(fields(p.locate(5, 3n, cfg.service)).get(1).value, cfg.service)
  assert.equal(route({ ...secure, proxy: cfg.service }).service, cfg.service)
  for (const msg of [ns, p.openDirectory(2n), p.locate(5, 3n, cfg.service)]) {
    assert.equal(msg.bytes.includes('proxy-only'), false)
  }
  const open = p.openConnection(1n, cfg, false, true)
  assert.equal(fields(open).get(7).value, cfg.service)
  for (const [packet, index] of [[open, 4], [p.openService(2n, cfg.identity), 3], [p.acceptChannel(4n, 7, cfg.identity), 2]]) {
    assert.deepEqual(fields(packet).get(index), { type: 'byte[]', value: Buffer.from('proxy-only') })
  }
})

test('direct and multiplexed endpoints require a concrete host, port and trusted policy', () => {
  for (const host of ['localhost', '::', '192.0.2.1', 'localhost/path', 'bad name']) {
    assert.throws(() => checked({ host, port: 1 }, false))
  }
  const lookup = p.locate(7, 3n, 'p')
  const decode = value => lookup.read(response(7, 3, [[3, value]], 0, 1))
  assert.deepEqual(decode(pair(~(7574 << 16 | 8), '::1')), { host: '::1', port: 7574, subport: 8 })
  assert.throws(() => decode({ type: 'null' }), ExtendProxyNotFoundError)
  for (const bad of [str('host:port'), { type: 'Object[]', value: [str('host')] }, { type: 'Object[]', value: [int(1), int(2)] }]) {
    assert.throws(() => decode(bad))
  }
  assert.deepEqual(decode(pair(~(50000 << 16 | 8))), { host: '127.0.0.1', port: 50000, subport: 8 })
  assert.throws(() => route({ ...options, address: label(65535), subport: 9 }))
  for (const bad of [0, -1, ~(123 << 16), ~(63333 << 16), ~5]) assert.throws(() => checked(decode(pair(bad)), true))
  assert.equal(route({ ...options, address: '[::1]:5555', subport: 5 }).address.subport, 5)
})

test('invalid TLS, proxy, discovery and mixed provider settings fail before dialing', async () => {
  const bad = [
    { subport: -1 }, { subport: 65536 }, { subport: 0 }, { proxy: 'already:scoped', scope: 'other' },
    { address: 'coherence:///host:7574/cluster' }, { address: 'coherence:///host:7574', proxy: 'p' },
    { address: 'coherence:///host:7574/c', proxy: 'p', subport: 3 }, { address: 'coherence:///host:7574/c/d', proxy: 'p' },
    { address: 'coherence:///host:7574/c', proxy: 'a:b:c' }, { proxy: 'a:' }, { proxy: '' }, { proxy: ':p' },
    { address: 'user@host:5555' }, { address: 'host:80?proxy=foo' }, { address: '[localhost]:7' },
    { identityToken: Buffer.alloc(0) }, { identityToken: 'token' }, { reconnect: 1 },
    { tls: { serverName: 'fixed.test', rejectUnauthorized: false } }, { tls: null }, { tls: {} },
    { tls: { serverName: '', ca: 'bad' } }, { tls: { serverName: 'host', key: 'private' } },
    { tls: { serverName: 'host', key: 'private', cert: 'broken' } }, { plaintext: true }
  ]
  for (const extra of bad) await assert.rejects(Session.connect({ ...secure, ...extra }), TypeError)
  for (const extra of [{ address: 'coherence:///directory:7574/c', proxy: 'p' }, { identityToken: Buffer.of(1) }]) {
    await assert.rejects(Session.connect({ ...options, ...extra }), TypeError)
  }
  await assert.rejects(Session.connect({ transport: 'grpc', tls: secure.tls }), TypeError)
  for (const key of ['identityToken', 'reconnect', 'proxy', 'subport']) {
    await assert.rejects(Session.connect({ transport: 'grpc', [key]: true }), TypeError)
  }
})

test('only the exact OpenConnection redirect form is routable, with a required success echo', () => {
  const open = p.openConnection(1n)
  const redirected = p.openConnection(1n, undefined, false, true)
  const fields = redirect([pair(9999)])
  const frame = response(0, 1, fields)
  assert.deepEqual(open.read(frame), [{ host: '127.0.0.1', port: 9999 }])
  for (let i = 0; i < frame.length; ++i) assert.throws(() => open.read(frame.subarray(0, i)))
  assert.throws(() => redirected.read(frame))
  assert.throws(() => p.openConnection(1n, undefined, true).read(frame))
  assert.throws(() => p.openService(1n).read(response(0, 1, fields, 12)))
  for (const malformed of [
    redirect([]), redirect(Array(33).fill(pair(8))), fields.slice(0, -1), fields.slice(1), [...fields, [12, yes]]
  ]) assert.throws(() => open.read(response(0, 1, malformed)))
  for (const [i, bad] of [[0, str('other')], [1, int(0)], [2, str('trace')], [3, str('cause')]]) {
    const altered = redirect([pair(9999)])
    altered[1][1].fields[i][1] = bad
    assert.throws(() => open.read(response(0, 1, altered)))
  }
  const success = [[3, uuids], [10, yes]]
  redirected.read(response(0, 1, success))
  assert.throws(() => open.read(response(0, 1, success)))
  assert.throws(() => redirected.read(response(0, 1, success.slice(0, 1))))
  assert.throws(() => open.read(response(0, 1, fields.slice(0, 2))), err =>
    err.message === 'Extend peer rejected the request' && !err.cause && !err.stack.includes('private stack') && !err.stack.includes('private remote message'))
})

async function endpoint (t) {
  const server = createServer()
  const peers = []
  server.on('connection', socket => {
    peers.push(socket)
    socket.on('error', () => socket.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    for (const socket of peers) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  })
  const port = server.address().port
  const next = async () => {
    const [socket] = await once(server, 'connection')
    const stream = socket[Symbol.asyncIterator]()
    const request = async (subport = 0) => {
      const reader = new p.FrameReader()
      let prefix = subport ? Buffer.alloc(8) : undefined
      let used = 0
      for (;;) {
        const { value, done } = await stream.next()
        assert.equal(done, false)
        let data = value
        if (prefix) {
          const n = data.copy(prefix, used, 0, 8 - used)
          used += n
          if (used < 8) continue
          assert.equal(prefix.readUInt32BE(), 0x5ac1e000)
          assert.equal(prefix.readUInt32BE(4), subport)
          prefix = undefined
          data = value.subarray(n)
        }
        const body = reader.push(data)
        if (body) return wire.deserializeRaw(body.subarray(1))
      }
    }
    const send = body => socket.write(Buffer.concat([wire.serializeRaw(int(body.length)).subarray(1), body]))
    return { socket, request, send }
  }
  return { port, next, peers, address: label(port) }
}

async function welcome (peer, subport, redirected = false) {
  const msg = await peer.request(subport)
  assert.equal(msg.typeId, 1)
  assert.equal(new Map(msg.fields).get(10).value, true)
  assert.equal(new Map(msg.fields).has(11), redirected)
  peer.send(response(0, 1, [[3, uuids], [6, { type: 'Map', value: [[str('NamedCacheProtocol'), int(10)]] }], ...(redirected ? [[10, yes]] : [])]))
  assert.equal((await peer.request()).typeId, 11)
  peer.send(response(0, 2, [[3, int(9)]], 12))
}

async function accepted (peer) {
  const uri = str('channel:7#NamedCacheProtocol')
  assert.equal((await peer.request()).typeId, 1)
  peer.send(response(9, 3, [[3, uri]], 0, 1))
  assert.equal((await peer.request()).typeId, 13)
  peer.send(response(0, 4, [[3, int(7)]], 14))
}

test('one ordered list advances on an unavailable TCP endpoint and sends a subport prefix', async t => {
  const from = await endpoint(t)
  const to = await endpoint(t)
  const first = from.next()
  const second = to.next()
  const closed = createServer()
  closed.listen(0, '127.0.0.1')
  await once(closed, 'listening')
  const port = closed.address().port
  await new Promise(resolve => closed.close(resolve))
  const opening = Session.connect({ ...options, address: from.address, subport: 15 })
  const initial = await first
  await initial.request(15)
  initial.send(response(0, 1, redirect([pair(port), pair(~(to.port << 16 | 8))])))
  await welcome(await second, 8, true)
  const session = await opening
  assert.equal(session.capabilities.endpoint, to.address + '/8')
  assert.equal(session.capabilities.negotiated.namedCache, 10)
  const readiness = assert.rejects(session.getCache('test').ready, require('../../lib').UnsupportedOperationError)
  await accepted(await second)
  await readiness
  await session.close()
})

for (const reason of ['loop', 'duplicate', 'unsafe', 'refused', 'recursive']) {
  test('reject ' + reason + ' redirects without trying later candidates', async t => {
    const from = await endpoint(t)
    const to = await endpoint(t)
    const other = await endpoint(t)
    const first = from.next()
    const attempted = ['refused', 'recursive'].includes(reason)
    const target = attempted && to.next()
    const done = assert.rejects(Session.connect({ ...options, address: from.address }))
    const initial = await first
    await initial.request()
    const routes = { loop: [pair(from.port)], duplicate: [pair(to.port), pair(to.port)],
      unsafe: [pair(to.port), pair(1, '192.0.2.1')] }
    initial.send(response(0, 1, redirect(routes[reason] || [pair(to.port), pair(other.port)])))
    if (target) {
      const peer = await target
      await peer.request()
      peer.send(response(0, 1, redirect([pair(other.port)]).slice(0, reason === 'refused' ? 2 : 4)))
    }
    await done
    assert.equal(to.peers.length, attempted ? 1 : 0)
    assert.equal(other.peers.length, 0)
  })
}

for (const stage of ['directory', 'tls', 'handshake']) {
  test('caller cancellation during ' + stage + ' closes the opening socket', async t => {
    const server = await endpoint(t)
    const pending = server.next()
    const config = stage === 'tls' ? secure : options
    const address = stage === 'directory' ? 'coherence:///' + server.address + '/cluster' : server.address
    const ctrl = new AbortController()
    const opened = assert.rejects(Session.connect({ ...config, address, proxy: 'p', signal: ctrl.signal }), { name: 'AbortError' })
    const { socket } = await pending
    const end = once(socket, 'close')
    await once(socket, 'data')
    ctrl.abort()
    await Promise.all([opened, end])
  })
}

async function sessionPair (t) {
  const server = await endpoint(t)
  const pending = server.next()
  const opening = Session.connect({ ...options, address: server.address, reconnect: true })
  const peer = await pending
  await welcome(peer)
  const session = await opening
  const cache = session.getCache('test')
  const first = cache.has('k')
  await accepted(peer)
  assert.equal((await peer.request()).typeId, 21)
  peer.send(response(7, 5, [[3, { type: 'Map', value: [] }]], 0, 10))
  assert.equal(await first, false)
  return { session, cache, server, peer }
}

test('cancellation after dispatch retires a generation and rejects queued work without replay', async t => {
  const { session, cache, server, peer } = await sessionPair(t)
  const ctrl = new AbortController()
  const transitions = []
  session.on(event.SessionLifecycleEvent.DISCONNECTED, () => transitions.push(session.capabilities.generation))
  session.on(event.SessionLifecycleEvent.RECONNECTED, () => transitions.push(session.capabilities.generation))
  const lost = assert.rejects(cache.set('k', 11, 0, ctrl.signal), UncertainMutationError)
  assert.equal((await peer.request()).typeId, 5)
  const queued = assert.rejects(cache.delete('k'), e => !(e instanceof UncertainMutationError))
  ctrl.abort()
  await Promise.all([lost, queued])
  assert.equal(session.closed, false)
  assert.equal(session.capabilities.endpoint, undefined)
  assert.equal(server.peers.length, 1)
  const incoming = server.next()
  const reading = cache.getOrDefault('k', 5)
  const replacement = await incoming
  await welcome(replacement)
  await accepted(replacement)
  assert.equal((await replacement.request()).typeId, 21)
  // An old stream cannot confirm the next request, even with reused IDs.
  const missing = response(7, 5, [[3, { type: 'Map', value: [] }]], 0, 10)
  peer.send(response(7, 5, [[3, int(1)]], 0, 10))
  replacement.send(missing)
  assert.equal(await reading, 5)
  assert.equal(session.capabilities.generation, 2)
  assert.equal(cache, session.getMap('test'))
  await session.close()
  assert.deepEqual(transitions, [undefined, 2])
})

test('close interrupts fresh admission, rejects its waiters and settles all owned sockets', async t => {
  const { session, cache, server, peer } = await sessionPair(t)
  const lost = assert.rejects(cache.has('k'))
  await peer.request()
  peer.socket.end()
  await lost
  const next = server.next()
  const reconnecting = assert.rejects(cache.get('k'), /closed/)
  const queued = assert.rejects(cache.set('later', 1), /closed/)
  const replacement = await next
  await replacement.request()
  const ended = once(replacement.socket, 'close')
  replacement.socket.resume()
  await Promise.all([session.close(), reconnecting, queued, ended])
  assert.equal(cache.released, true)
  assert.equal(session.capabilities.negotiated, undefined)
})

test('disconnected release is local and a canceled queued operation leaves its peer usable', async t => {
  const { session, cache, server, peer } = await sessionPair(t)
  const lost = assert.rejects(cache.get('k'))
  await peer.request()
  const abort = new AbortController()
  const canceled = assert.rejects(cache.encoded().set('k', require('../../lib').pof.encode(9), 0, abort.signal), { name: 'AbortError' })
  abort.abort()
  await canceled
  assert.equal(session.capabilities.generation, 1)
  peer.socket.destroy()
  await lost
  await cache.release()
  assert.equal(server.peers.length, 1)
  assert.equal(cache.released, true)
  assert.notEqual(session.getMap('test'), cache)
  await session.close()
})

test('directory subport and scoped lookup resolve a fresh multiplexed proxy only after a full response', async t => {
  const ns = await endpoint(t)
  const proxy = await endpoint(t)
  const first = ns.next()
  const candidate = proxy.next()
  const opening = Session.connect({ ...options, address: 'coherence:///' + ns.address + '/demo', proxy: 'tenant:Proxy' })
  const directory = await first
  const hello = new Map((await directory.request(3)).fields)
  assert.equal(hello.get(6).value, 'demo')
  assert.equal(hello.get(7).value, 'NameService')
  assert.equal(hello.has(4), false)
  directory.send(response(0, 1, [[3, uuids]]))
  const service = new Map((await directory.request()).fields)
  assert.equal(service.get(1).value, 'NameServiceProtocol')
  assert.equal(service.get(2).value, 'NameService')
  directory.send(response(0, 2, [[3, int(9)]], 12))
  assert.equal(new Map((await directory.request()).fields).get(1).value, 'tenant:Proxy')
  assert.equal(proxy.peers.length, 0)
  directory.send(response(9, 3, [[3, pair(~(proxy.port << 16 | 4))]], 0, 1))
  await welcome(await candidate, 4)
  const session = await opening
  assert.equal(session.capabilities.endpoint, proxy.address + '/4')
  await session.close()
})

test('the original deadline covers a stalled native opening with no second dial', async t => {
  const server = await endpoint(t)
  const pending = server.next()
  const expired = assert.rejects(Session.connect({ ...options, reconnect: true, address: server.address,
    requestTimeoutInMillis: 400 }), { name: 'TimeoutError' })
  const peer = await pending
  await peer.request()
  const closed = once(peer.socket, 'close')
  peer.socket.resume()
  await Promise.all([expired, closed])
  assert.equal(server.peers.length, 1)
})

test('an unsuccessful recovery publishes no endpoint and a later call binds a new channel', async t => {
  const { session, cache, server, peer } = await sessionPair(t)
  const lost = assert.rejects(cache.get('k'))
  await peer.request()
  peer.socket.destroy()
  await lost
  const failed = server.next()
  const denied = assert.rejects(cache.delete('k'), err =>
    !(err instanceof UncertainMutationError) && err.message === 'Extend peer rejected the request')
  const refusal = await failed
  await refusal.request()
  refusal.send(response(0, 1, redirect([pair(1)]).slice(0, 2)))
  await denied
  assert.equal(session.capabilities.endpoint, undefined)
  assert.equal(session.capabilities.generation, undefined)
  assert.equal(cache.active, true)
  const fresh = server.next()
  const reading = cache.has('k')
  const replacement = await fresh
  await welcome(replacement)
  await accepted(replacement)
  assert.equal((await replacement.request()).typeId, 21)
  replacement.send(response(7, 5, [[3, { type: 'Map', value: [] }]], 0, 10))
  assert.equal(await reading, false)
  assert.equal(session.capabilities.generation, 2)
  await session.close()
})
