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
const { PofFrame } = require('../../lib/pof-frame')
const { ExtendSession, UncertainMutation } = require('../../lib/internal/extend/session')
const { FrameReader } = require('../../lib/internal/extend/protocol')

const value = new PofFrame(Buffer.from('1564', 'hex'))
const missing = '07000a004205035b0040'
const read = '07150a0042050157014c04154e016b40'
const put = '07050a004205014c04154e016b024c02156440'

// Script a single connection and hold responses until the test can
// distinguish queued cancellation from loss after the peer saw a write.
async function setup (t) {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let connections = 0
  server.on('connection', () => { ++connections })
  const incoming = once(server, 'connection')
  const opening = ExtendSession.open(server.address().port)
  const [peer] = await incoming
  const stream = peer[Symbol.asyncIterator]()
  const request = async () => {
    const reader = new FrameReader()
    for (;;) {
      const { value, done } = await stream.next()
      assert.equal(done, false)
      const body = reader.push(value)
      if (body) return body.toString('hex')
    }
  }
  const send = data => {
    const body = Buffer.from(data, 'hex')
    assert.ok(body.length < 64)
    peer.write(Buffer.concat([Buffer.of(body.length), body]))
  }
  let session
  t.after(async () => {
    session?.close()
    peer.destroy()
    await new Promise(resolve => server.close(resolve))
    assert.equal(connections, 1)
  })
  assert.match(await request(), /^000103004201/)
  const uuid = '0e0000420140'
  send('000004004201035702' + uuid + uuid + '40')
  assert.match(await request(), /^000b03004202/)
  send('000c0400420203410940')
  session = await opening
  const acquiring = session.ensure('test')
  assert.equal(await request(), '090101004203014e047465737440')
  const uri = Buffer.from('channel:7#NamedCacheProtocol')
  send('090001004203034e' + uri.length.toString(16) + uri.toString('hex') + '40')
  assert.equal(await request(), '000d0300420401410740')
  send('000e0400420403410740')
  return { session, handle: await acquiring, peer, request, send }
}

test('cancel a queued mutation without dispatch, then reuse the same channel', async t => {
  const { handle, request, send } = await setup(t)
  const pending = handle.lookup('k')
  assert.equal(await request(), read)
  const controller = new AbortController()
  const canceled = handle.put('k', value, controller.signal)
  controller.abort()
  await assert.rejects(canceled, { name: 'AbortError' })
  send(missing)
  assert.equal(await pending, undefined)
  const again = handle.lookup('k')
  assert.equal(await request(), read.replace('4205', '4206'))
  send(missing.replace('4205', '4206'))
  assert.equal(await again, undefined)
})

test('invalid keys and values fail before dispatch, mutations retain admitted bytes', async t => {
  const { handle, request, send } = await setup(t)
  await assert.rejects(handle.lookup(null), /Missing POF key/)
  await assert.rejects(handle.put('k', Buffer.of(0)), TypeError)
  const pending = handle.lookup('k')
  assert.equal(await request(), read)
  const key = Buffer.of(1, 2)
  const queued = handle.put(key, value)
  key.fill(0)
  send(missing)
  await pending
  assert.equal(await request(), '07050a004206014c05154c020102024c02156440')
  send('07000a004206036440')
  await queued
})

for (const mode of ['cancel', 'close', 'lost', 'wrong-id', 'truncated']) {
  test('uncertain mutation on ' + mode + ' after dispatch retires the session without replay', async t => {
    const { peer, request, send, handle, session } = await setup(t)
    const controller = new AbortController()
    const pending = assert.rejects(handle.put('k', value, controller.signal), UncertainMutation)
    assert.equal(await request(), put)
    const bytesBeforeLoss = peer.bytesRead
    const queued = assert.rejects(handle.remove('k'), err => !(err instanceof UncertainMutation))
    switch (mode) {
      case 'cancel': controller.abort(); break
      case 'close': session.close(); break
      case 'lost': peer.end(); break
      case 'wrong-id': send('07000a004206036440'); break
      case 'truncated': peer.end(Buffer.of(10, 7)); break
    }
    await Promise.all([pending, queued])
    await assert.rejects(session.ensure('test'))
    assert.equal(peer.bytesRead, bytesBeforeLoss)
  })
}

test('release invalidates operations behind it on every alias', async t => {
  const { handle, session, request } = await setup(t)
  const alias = await session.ensure('test')
  assert.equal(handle, alias)
  const released = handle.release()
  const stale = assert.rejects(alias.remove('k'), /released/)
  assert.equal(await request(), '00140300410740')
  await Promise.all([released, stale])
  await alias.release()
})

test('a duplicate cache channel invalidates the connection before acceptance', async t => {
  const { session, request, send, handle } = await setup(t)
  const blocked = assert.rejects(session.ensure('another'), /Duplicate Extend channel/)
  assert.match(await request(), /^090101004205/)
  send('090001004205034e1c' + Buffer.from('channel:7#NamedCacheProtocol').toString('hex') + '40')
  await blocked
  await assert.rejects(handle.lookup('k'))
})

test('bounded waiting and close settle outstanding reads without sending a queued write', async t => {
  const { handle, session, request, peer } = await setup(t)
  const pending = assert.rejects(handle.lookup('k'), /closed/)
  assert.equal(await request(), read)
  const queued = Array.from({ length: 16 }, () => assert.rejects(handle.put('k', value), /closed/))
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
  await assert.rejects(session.ensure('test'))
})

test('invalid ports and already canceled connects fail before opening a socket', async () => {
  for (const port of [0, -1, 1.5, '127.0.0.1', 65536]) {
    await assert.rejects(ExtendSession.open(port), RangeError)
  }
  await assert.rejects(ExtendSession.open(1, undefined, AbortSignal.abort()), { name: 'AbortError' })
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
