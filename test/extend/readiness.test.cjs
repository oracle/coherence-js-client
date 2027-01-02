/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:net')
const { test } = require('node:test')
const { Session, event, UnsupportedOperationError } = require('../../lib')
const { PofSerializer } = require('../../lib/pof')
const { PofContext } = require('../../lib/pof-context')
const p = require('../../lib/internal/extend/protocol')
const op = require('../../lib/internal/extend/operations')
const wire = new PofSerializer()
const codec = new PofContext()
const int = value => ({ type: 'Integer', value })
const str = value => ({ type: 'String', value })
const long = value => ({ type: 'Long', value })
const nil = { type: 'null' }
const uuid = { type: 'UserType', typeId: 14, version: 0, fields: [[0, long(1n)]] }
const uuids = { type: 'Object[]', value: [uuid, uuid] }
const selected = (...value) => [6, { type: 'Map', value }]
const cacheVersion = version => selected([str('NamedCacheProtocol'), int(version)])
const raw = bytes => new p.FrameReader().push(bytes)
const opened = (fields = [], redirected = false) => raw(p.frame(0, 0, 4,
  [[0, long(1n)], [3, uuids], ...fields, ...(redirected ? [[10, p.yes]] : [])]))

test('negotiate cache 11 through 10, omitted selections use offered current and each profile is separate', () => {
  const open = p.openConnection(1n)
  const hello = wire.deserializeRaw(raw(open.bytes).subarray(1))
  assert.deepEqual(hello.fields[3][1].value.map(([k, v]) => [k.value, v.value]), [
    ['MessagingProtocol', [3, 3]], ['CacheServiceProtocol', [1, 1]], ['NamedCacheProtocol', [11, 10]]
  ])
  const expected = { MessagingProtocol: 3, CacheServiceProtocol: 1, NamedCacheProtocol: 11 }
  assert.deepEqual(open.read(opened()), expected)
  assert.deepEqual(open.read(opened([selected()])), expected)
  assert.deepEqual(open.read(opened([cacheVersion(10)])), { ...expected, NamedCacheProtocol: 10 })
  assert.deepEqual(open.read(opened([selected(...Object.entries(expected).map(([k, v]) => [str(k), int(v)]))])), expected)
  assert.deepEqual(p.openConnection(1n, undefined, true).read(opened()), { MessagingProtocol: 3, NameServiceProtocol: 1 })
  assert.deepEqual(p.openConnection(1n, undefined, false, false, 'topic').read(opened()),
    { MessagingProtocol: 3, TopicServiceProtocol: 1, NamedTopicProtocol: 1 })
  assert.deepEqual(p.openConnection(1n, undefined, false, true).read(opened([cacheVersion(10)], true)),
    { ...expected, NamedCacheProtocol: 10 })
})

for (const [label, selection] of [
  ['too old', cacheVersion(9)], ['too new', cacheVersion(12)], ['zero', cacheVersion(0)],
  ['negative', cacheVersion(-1)], ['Long width', selected([str('NamedCacheProtocol'), long(10n)])],
  ['compact width', selected([str('NamedCacheProtocol'), { type: 'Compact', value: 10 }])],
  ['string version', selected([str('NamedCacheProtocol'), str('10')])],
  ['unknown protocol', selected([str('Other'), int(1)])],
  ['other profile', selected([str('NamedTopicProtocol'), int(1)])],
  ['messaging changed', selected([str('MessagingProtocol'), int(4)])],
  ['service changed', selected([str('CacheServiceProtocol'), int(2)])],
  ['duplicate protocol', selected([str('NamedCacheProtocol'), int(10)], [str('NamedCacheProtocol'), int(11)])],
  ['non-string name', selected([int(1), int(10)])], ['null map', [6, nil]],
  ['collection map', [6, { type: 'List', value: [] }]]
]) test('reject invalid selected versions: ' + label, () => assert.throws(() => p.openConnection(1n).read(opened([selection]))))

test('request, reply and event codecs use the selected factory, not the offered maximum', () => {
  for (const version of [10, 11]) {
    const request = op.size(7, 1n, version)
    assert.equal(wire.deserializeRaw(raw(request.bytes).subarray(1)).version, version)
    assert.equal(request.read(raw(p.frame(7, 0, version, [[0, long(1n)], [3, int(2)]]))), 2)
    assert.throws(() => request.read(raw(p.frame(7, 0, version === 10 ? 11 : 10, [[0, long(1n)], [3, int(2)]]))))
    const notice = raw(p.frame(7, 13, version, [[7, p.yes]]))
    assert.equal(p.lifecycle(notice, version).kind, 'truncate')
    assert.throws(() => p.lifecycle(notice, version === 10 ? 11 : 10))
  }
})

// A complete local peer with explicit protocol selection. It reuses numeric
// channel IDs on later sockets to catch accidental retention of old codecs.
async function fixture (t, versions = [11], response = name => ({ type: 'Boolean', value: name !== 'empty' })) {
  const states = []
  const errors = []
  const server = createServer(socket => {
    const version = versions[Math.min(states.length, versions.length - 1)]
    const state = { socket, version, calls: [], names: new Map(), listeners: new Set() }
    states.push(state)
    const reader = new p.FrameReader()
    state.send = (ch, type, fields, v = version) => socket.write(p.frame(ch, type, v, fields))
    socket.on('error', () => {})
    socket.on('data', bytes => {
      try {
        while (bytes.length) {
          const { body, used } = reader.read(bytes)
          bytes = bytes.subarray(used)
          if (!body) continue
          const [ch, offset] = p.prefix(body)
          const msg = wire.deserializeRaw(body.subarray(offset))
          state.calls.push({ ch, ...msg })
          const fields = new Map(msg.fields)
          const id = fields.get(0)
          const answer = value => state.send(ch, 0, [[0, id], [3, value]], ch === 9 ? 1 : version)
          if (!ch) {
            if (msg.typeId === 1) state.send(0, 0, [[0, id], [3, uuids], ...(version === 10 ? [cacheVersion(10)] : [])], 4)
            else if (msg.typeId === 11) state.send(0, 12, [[0, id], [3, int(9)]], 4)
            else if (msg.typeId === 13) state.send(0, 14, [[0, id], [3, fields.get(1)]], 4)
            else assert.equal(msg.typeId, 20)
          } else if (ch === 9) {
            assert.equal(msg.version, 1)
            assert.equal(msg.typeId, 1)
            const channel = state.names.size + 7
            state.names.set(channel, fields.get(1).value)
            answer(str('channel:' + channel + '#NamedCacheProtocol'))
          } else {
            assert.equal(msg.version, version)
            if (msg.typeId === 61) {
              assert.equal(version, 11)
              const value = response(state.names.get(ch), state, ch, id)
              if (Buffer.isBuffer(value)) socket.write(value)
              else if (value !== undefined) answer(value)
            } else if (msg.typeId === 21) answer({ type: 'Map', value: [] })
            else if (msg.typeId === 5) answer(nil)
            else if (msg.typeId === 11) { state.listeners.add(ch); answer(nil) }
            else assert.fail('unexpected request ' + msg.typeId)
          }
        }
      } catch (error) { errors.push(error); socket.destroy() }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let session
  t.after(async () => {
    await session?.close()
    for (const { socket } of states) socket.destroy()
    await new Promise(resolve => server.close(resolve))
    assert.deepEqual(errors, [])
  })
  session = await Session.connect({ transport: 'extend', format: 'pof', plaintext: true,
    address: '127.0.0.1:' + server.address().port, reconnect: true, requestTimeoutInMillis: 1500 })
  return { session, states }
}

test('cache readiness true and false are fresh reads; aliases share release', async t => {
  let ready = true
  const { session, states } = await fixture(t, [11], name => ({ type: 'Boolean', value: name === 'available' && ready }))
  const cache = session.getCache('available')
  assert.equal(session.getMap('available'), cache)
  assert.equal(await cache.ready, true)
  ready = false
  assert.equal(await cache.ready, false)
  assert.equal(await session.getCache('empty').ready, false)
  assert.equal(session.capabilities.negotiated.namedCache, 11)
  assert.ok(session.capabilities.operations.includes('ready'))
  await cache.release()
  const count = states[0].calls.length
  await assert.rejects(cache.ready, /released/)
  assert.equal(states[0].calls.length, count)
  assert.equal(session.capabilities.deployment, 'unknown')
})

test('retained handles and listener registrations use 11 to 10 to 11 with no readiness dispatch on 10', async t => {
  const { session, states } = await fixture(t, [11, 10, 11])
  const cache = session.getCache('available')
  const listener = new event.MapListener()
  const updates = []
  listener.on('update', e => updates.push(e.newValue))
  await cache.addMapListener(listener, 'key')
  for (const [index, version] of [11, 10, 11].entries()) {
    if (index) {
      const lost = once(session, event.SessionLifecycleEvent.DISCONNECTED)
      states[index - 1].socket.destroy()
      await lost
    }
    if (version === 11) assert.equal(await cache.ready, true)
    else await assert.rejects(cache.ready, UnsupportedOperationError)
    const state = states[index]
    assert.equal(session.capabilities.negotiated.namedCache, version)
    assert.equal(session.capabilities.generation, index + 1)
    assert.ok(state.listeners.has(7))
    assert.equal(state.calls.filter(m => m.typeId === 61).length, version === 11 ? 1 : 0)
    assert.equal(await cache.set('key', index), null)
    const delivered = once(listener, 'update')
    state.send(7, 13, [[0, int(2)], [2, p.binary(codec.serialize('key'))],
      [3, p.binary(codec.serialize(index))], [4, p.binary(codec.serialize(index - 1))]])
    await delivered
  }
  assert.deepEqual(updates, [0, 1, 2])
  await cache.release()
  const lost = once(session, event.SessionLifecycleEvent.DISCONNECTED)
  states[2].socket.destroy()
  await lost
  await assert.rejects(cache.ready, /released/)
  assert.equal(states.length, 3)
})

for (const bad of [nil, int(0), { type: 'Compact', value: false }]) {
  test('malformed readiness result is an error, never storage false: ' + bad.type, async t => {
    const { session } = await fixture(t, [11], () => bad)
    await assert.rejects(session.getCache('available').ready, /Invalid Extend response/)
    assert.equal(session.capabilities.negotiated, undefined)
  })
}

test('a channel close after readiness in the same chunk retires the observation', async t => {
  const { session } = await fixture(t, [11], (_, state, ch, id) => Buffer.concat([
    p.frame(ch, 0, 11, [[0, id], [3, { type: 'Boolean', value: true }]]),
    p.frame(0, 20, 4, [[0, int(ch)], [1, nil]])
  ]))
  const cache = session.getCache('available')
  await assert.rejects(cache.ready, /released/)
  assert.equal(cache.released, true)
  assert.equal(session.closed, false)
})

for (const failure of ['refusal', 'socket loss', 'deadline', 'session close']) {
  test('readiness ' + failure + ' rejects without reporting false or replaying', async t => {
    const observed = Promise.withResolvers()
    const { session, states } = await fixture(t, [11], (_, state, ch, id) => {
      observed.resolve()
      if (failure === 'refusal') return p.frame(ch, 0, 11, [[0, id], [1, p.yes], [3, nil]])
      if (failure === 'socket loss') state.socket.destroy()
    })
    const reading = assert.rejects(session.getCache('available').ready, error =>
      !(error instanceof UnsupportedOperationError) && /rejected|closed|aborted/.test(error.message))
    await observed.promise
    if (failure === 'session close') await session.close()
    await reading
    assert.equal(states.length, 1)
    assert.equal(states[0].calls.filter(m => m.typeId === 61).length, 1)
  })
}
