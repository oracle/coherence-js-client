/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { createServer, connect } = require('node:net')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const { Session, Filters, Extractors, event } = require('../../lib')
const { Peer } = require('../../lib/internal/extend/peer')
const { FrameReader, prefix } = require('../../lib/internal/extend/protocol')
const { PofSerializer } = require('../../lib/pof')
const wire = new PofSerializer()
const collect = async rows => { const all = []; for await (const row of rows) all.push(row); return all }
async function until (condition) {
  const deadline = Date.now() + 6000
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Membership recovery timed out')
    await delay(10)
  }
}

// Keep the Java server live. Hold only this reader's connections while an
// independent writer changes storage and every local image is withdrawn.
async function gate (port) {
  let held = false
  const sockets = new Set(); const waiting = new Set()
  const forward = client => {
    if (client.destroyed) return
    const proxy = connect(port, '127.0.0.1'); sockets.add(proxy)
    for (const socket of [client, proxy]) {
      socket.on('error', () => socket.destroy())
      socket.on('close', () => { sockets.delete(socket); client.destroy(); proxy.destroy() })
    }
    client.pipe(proxy); proxy.pipe(client)
  }
  const server = createServer(client => {
    sockets.add(client)
    client.on('error', () => client.destroy())
    client.on('close', () => { sockets.delete(client); waiting.delete(client) })
    if (held) waiting.add(client)
    else forward(client)
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  return {
    port: server.address().port,
    hold () { held = true; for (const s of sockets) s.destroy() },
    resume () { held = false; for (const s of waiting) forward(s); waiting.clear() },
    async close () { for (const s of sockets) s.destroy(); await new Promise(resolve => server.close(resolve)) }
  }
}

module.exports = async function membership (port) {
  const relay = await gate(port)
  const options = { transport: 'extend', plaintext: true, format: 'pof', reconnect: true }
  const writer = await Session.connect({ ...options, address: '127.0.0.1:' + port })
  let reader, keyView, extracted
  const original = Peer.prototype.call
  const acks = new WeakMap()
  const records = []
  let phase = 'entries'
  // Count complete response bodies, excluding framing, ACKs and notifications.
  // This also witnesses the filter ACKs on each actual peer/cache channel.
  Peer.prototype.call = function (channel, build, limit, mutation) {
    const peer = this
    let byChannel = acks.get(peer)
    if (!byChannel) acks.set(peer, byChannel = new Map())
    let registered = byChannel.get(channel)
    if (!registered) byChannel.set(channel, registered = new Set())
    return original.call(peer, channel, (...args) => {
      const request = build(...args)
      const raw = new FrameReader().push(request.bytes)
      const [, offset] = prefix(raw)
      const msg = wire.deserializeRaw(raw.subarray(offset)); const fields = new Map(msg.fields)
      if (msg.typeId === 41 && phase.includes('view')) {
        assert.ok(registered.size >= 2, 'both filter ACKs on this channel precede membership scan')
        assert.equal(fields.get(2)?.value, true, 'view membership uses key-only requests')
      }
      return { bytes: request.bytes, read: body => {
        const result = request.read(body)
        if (msg.typeId === 12) {
          const id = fields.get(2).value
          if (fields.get(3)?.value === true) registered.add(id)
          else registered.delete(id)
        }
        if (msg.typeId === 41) {
          const [, start] = prefix(body)
          const reply = wire.deserializeRaw(body.subarray(start)); const values = new Map(reply.fields)
          const keyOnly = fields.get(2)?.value === true
          assert.equal(reply.typeId, 1000)
          assert.equal(values.get(2).value, keyOnly ? 1 : 2)
          records.push({ phase, keyOnly, bytes: body.length, rows: values.get(keyOnly ? 4 : 5).value.length,
            generation: reader?.capabilities.generation })
        }
        return result
      } }
    }, limit, mutation)
  }
  try {
    reader = await Session.connect({ ...options, address: '127.0.0.1:' + relay.port })
    const cache = reader.getCache('membership-values')
    const other = writer.getCache('membership-values')
    const entries = await collect(cache.streamEntries())
    assert.equal(entries.length, 257); assert.ok(entries.every(e => e.value.length === 4096))
    phase = 'keys'
    const expected = new Set(entries.map(e => e.key))
    assert.deepEqual(new Set(await collect(cache.streamKeys())), expected)
    phase = 'filtered keys'
    assert.deepEqual(new Set(await collect(await cache.keys(Filters.always()))), expected)
    phase = 'large keys'
    const large = await collect(reader.getCache('membership-keys').streamKeys())
    assert.equal(new Set(large).size, 257); assert.ok(large.every(k => k.length > 4096))
    assert.ok(records.filter(r => r.phase === phase).length > 1)
    phase = 'initial key view'
    keyView = await cache.keyView(Filters.always())
    assert.deepEqual(new Set(await collect(keyView)), expected)
    phase = 'initial extracted view'
    extracted = await cache.extractedView(Filters.always(), Extractors.identity())
    assert.equal(extracted.size, 257)
    const victim = entries[0].key
    assert.equal(extracted.get(victim).length, 4096)
    const before = reader.capabilities.generation
    const reset = Promise.all([once(keyView, 'reset'), once(extracted, 'reset')])
    phase = 'held view'
    relay.hold(); await reset
    assert.equal(keyView.ready, false); assert.equal(extracted.ready, false)
    assert.equal(keyView.metrics.residentEntries, 0); assert.equal(extracted.metrics.residentEntries, 0)
    assert.throws(() => keyView.has(victim)); assert.throws(() => extracted.get(victim))
    await other.delete(victim); await other.set(9000000001n, null)
    expected.delete(victim); expected.add(9000000001n)
    assert.equal((await other.getAll([victim, 9000000001n])).has(victim), false)
    phase = 'recovered view'
    relay.resume()
    await until(() => keyView.ready && extracted.ready)
    assert.ok(reader.capabilities.generation > before)
    assert.deepEqual(new Set(await collect(keyView)), expected)
    assert.equal(extracted.has(victim), false)
    assert.equal(extracted.has(9000000001n), true); assert.equal(extracted.get(9000000001n), null)
    assert.equal(extracted.size, 257)
    const bytes = label => records.filter(r => r.phase === label).reduce((n, r) => n + r.bytes, 0)
    assert.ok(bytes('entries') > 1024 * 1024)
    assert.ok(bytes('keys') < bytes('entries') / 100)
    assert.ok(bytes('filtered keys') < bytes('entries') / 100)
    assert.ok(bytes('initial key view') < bytes('entries') / 100)
    assert.ok(bytes('recovered view') < bytes('entries') / 50)
    assert.ok(records.filter(r => r.phase === 'recovered view').every(r => r.keyOnly && r.generation > before))
    console.log('PASS key-only membership measurements', JSON.stringify(records))
  } finally {
    await keyView?.close(); await extracted?.close()
    await reader?.close(); await writer.close(); await relay.close()
    Peer.prototype.call = original
  }
}
