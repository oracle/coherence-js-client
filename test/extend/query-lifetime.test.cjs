/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:net')
const { test } = require('node:test')
const { Session, event, Filters } = require('../../lib')
const { PofSerializer } = require('../../lib/pof')
const { PofContext } = require('../../lib/pof-context')
const p = require('../../lib/internal/extend/protocol')
const wire = new PofSerializer()
const codec = new PofContext()
const int = value => ({ type: 'Integer', value })
const str = value => ({ type: 'String', value })
const long = value => ({ type: 'Long', value })
const nil = { type: 'null' }
const uuid = { type: 'UserType', typeId: 14, version: 0, fields: [[0, long(1n)]] }
const uuids = { type: 'Object[]', value: [uuid, uuid] }

async function fixture (t, afterQuery) {
  const states = []; const errors = []
  const server = createServer(socket => {
    const reader = new p.FrameReader()
    const state = { socket, queries: 0, ensured: 0 }
    states.push(state)
    state.truncate = () => p.frame(7, 13, 11, [[7, p.yes]])
    state.close = () => p.frame(0, 20, 4, [[0, int(7)], [1, nil]])
    socket.on('error', () => {})
    socket.on('data', bytes => {
      try {
        while (bytes.length) {
          const { body, used } = reader.read(bytes); bytes = bytes.subarray(used)
          if (!body) continue
          const [ch, offset] = p.prefix(body)
          const msg = wire.deserializeRaw(body.subarray(offset)); const fields = new Map(msg.fields)
          const id = fields.get(0)
          const answer = value => socket.write(p.frame(ch, 0, ch === 9 ? 1 : 11, [[0, id], [3, value]]))
          if (!ch) {
            if (msg.typeId === 1) socket.write(p.frame(0, 0, 4, [[0, id], [3, uuids]]))
            else if (msg.typeId === 11) socket.write(p.frame(0, 12, 4, [[0, id], [3, int(9)]]))
            else if (msg.typeId === 13) socket.write(p.frame(0, 14, 4, [[0, id], [3, fields.get(1)]]))
            else assert.equal(msg.typeId, 20)
          } else if (ch === 9) {
            if (msg.typeId === 1) {
              state.ensured++
              // An old close during Ensure must stay retired until Accept.
              if (state.ensured > 1) socket.write(state.close())
              answer(str('channel:7#NamedCacheProtocol'))
            } else { assert.equal(msg.typeId, 2); answer({ type: 'Boolean', value: true }) }
          } else if (msg.typeId === 41) {
            state.queries++
            const keys = ['a', 'b'].map(k => p.binary(codec.serialize(k)))
            const keyOnly = fields.get(2)?.value === true
            const rows = keyOnly ? { type: 'List', value: keys }
              : { type: 'Map', value: keys.map(k => [k, p.binary(codec.serialize(1))]) }
            const response = p.frame(ch, 1000, 11, [[0, id], [2, { type: 'Compact', value: keyOnly ? 1 : 2 }],
              [keyOnly ? 4 : 5, rows], [7, nil], [8, nil]])
            socket.write(Buffer.concat([response, afterQuery?.(state) ?? Buffer.alloc(0)]))
          } else if (msg.typeId === 1) answer(int(2))
          else if (msg.typeId === 8) answer(nil) // Intentionally no truncate event before ACK.
          else assert.fail('unexpected request ' + msg.typeId)
        }
      } catch (err) { errors.push(err); socket.destroy() }
    })
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  let session
  t.after(async () => {
    await session?.close(); for (const s of states) s.socket.destroy()
    await new Promise(resolve => server.close(resolve)); assert.deepEqual(errors, [])
  })
  session = await Session.connect({ transport: 'extend', format: 'pof', plaintext: true, reconnect: true,
    address: '127.0.0.1:' + server.address().port, requestTimeoutInMillis: 2000 })
  return { session, states, cache: session.getCache('query') }
}

for (const action of ['release', 'destroy', 'truncate ACK', 'peer truncate', 'peer close', 'rebind', 'session close', 'cancel']) {
  test('real channel discards buffered final keys after ' + action, async t => {
    const { session, states, cache } = await fixture(t)
    const stop = new AbortController()
    const rows = cache.streamKeys(undefined, { signal: stop.signal })
    assert.deepEqual(await rows.next(), { value: 'a', done: false })
    if (action === 'release') await cache.release()
    if (action === 'destroy') await cache.destroy()
    if (action === 'truncate ACK') await cache.truncate()
    if (action === 'peer truncate') {
      const notice = once(cacheEvent(cache, event.MapLifecycleEvent.TRUNCATED), 'notice')
      states[0].socket.write(states[0].truncate()); await notice
    }
    if (action === 'peer close') {
      const notice = once(cacheEvent(cache, event.MapLifecycleEvent.RELEASED), 'notice')
      states[0].socket.write(states[0].close()); await notice
    }
    if (action === 'rebind') {
      const lost = once(session, event.SessionLifecycleEvent.DISCONNECTED)
      states[0].socket.destroy(); await lost
      assert.equal(await cache.size, 2)
      assert.equal(states.length, 2)
    }
    if (action === 'session close') await session.close()
    if (action === 'cancel') stop.abort(new Error('cancelled query'))
    await assert.rejects(rows.next())
    assert.equal(states.reduce((n, s) => n + s.queries, 0), 1)
    if (action === 'release') {
      const fresh = session.getCache('query')
      assert.deepEqual(await fresh.streamKeys().next(), { value: 'a', done: false })
      assert.equal(session.closed, false)
    }
  })
}
function cacheEvent (cache, kind) {
  const emitter = new (require('node:events').EventEmitter)()
  cache.on(kind, () => emitter.emit('notice'))
  return emitter
}
for (const notice of ['truncate', 'close']) {
  test('final query and ' + notice + ' in one read yield no stale first row', async t => {
    const { cache } = await fixture(t, state => state[notice]())
    await assert.rejects(cache.streamEntries().next())
  })
}
test('a filtered materialized collection still checks its producing channel on every delivery', async t => {
  const { cache } = await fixture(t)
  const keys = await cache.keys(Filters.always())
  const rows = keys[Symbol.iterator]()
  assert.equal(rows.next().value, 'a')
  await cache.truncate()
  assert.throws(() => rows.next(), /generation/)
  await assert.rejects(keys.size, /generation/)
})
