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
const { Session, UncertainMutationError, UnsupportedOperationError } = require('../../lib')
const { PofSerializer } = require('../../lib/pof')
const { frame, FrameReader, prefix, request, yes } = require('../../lib/internal/extend/protocol')
const { published, received, committed, opened, str, int } = require('../../lib/internal/extend/topic-wire')

// CE 26.10 system POF results including the envelope terminator.
// Shared with coherence-go-client 535e1426 and coherence-py-client 2ea6774e.
const pair = '9e0800004101016b025902009c080000410101840900004295034040019c08000041010184090000429503016a4040400441baff7f05429503069d0800004e0753756363657373404040'
const delivery = 'a2080000564c021112410315412a0a019503009fe4dea6da681112410315412b0a019503019fe4dea6da6802a10800004e075375636365737340038409000042400141bfffffff0f404040'
const ack = '570286090100410001840900004295034002870900004e09436f6d6d69747465644003644084090000429503016a4040'
const at = { page: 213n, offset: 0 }
const raw = new PofSerializer()
const result = hex => raw.deserializeRaw(Buffer.from(hex.slice(0, -2), 'hex'))
const decode = (hex, read) => request(7, 1, 1, 5n, [], read).read(Buffer.from('07000100420503' + hex, 'hex'))

test('exact channel and position across Java publish, delivery and commit', () => {
  const batch = decode(pair, value => published(value, 1, 2))
  const rows = decode(delivery, value => received(value, 2))
  assert.ok(batch.successful)
  assert.equal(batch.confirmedCount, 2)
  assert.deepEqual(rows.map(row => row.channel), [1, 1])
  assert.deepEqual(rows.map(row => row.position), [at, { ...at, offset: 1 }])
  assert.deepEqual(rows.map(row => row.position), batch.statuses.map(s => s.position))
  assert.deepEqual(rows.map(row => row.frame.toBuffer().toString('hex')), ['15412a', '15412b'])
  const reply = decode(ack, value => committed(value, 0, at))
  assert.ok(reply.successful)
  assert.deepEqual(reply.head, { ...at, offset: 1 })
  for (const hex of [pair, delivery, ack]) {
    for (let i = 0; i < hex.length; i += 2) assert.throws(() => decode(hex.slice(0, i), () => {}))
    assert.throws(() => decode(hex + '40', () => {}))
  }
})

test('publication backpressure preserves only the confirmed prefix', () => {
  for (const status of ['09546f70696346756c6c', '055265747279']) {
    const reply = decode(pair.replace('0753756363657373', status), value => published(value, 1, 3))
    assert.equal(reply.topicFull, status.startsWith('09'))
    assert.equal(reply.successful, false)
    assert.equal(reply.acceptedCount, 2)
    assert.deepEqual(reply.statuses.map(s => s.status), ['accepted', 'accepted', 'unreported'])
  }
  assert.throws(() => published(result(pair), 0, 2))
  assert.throws(() => published(result(pair), 1, 3))
  assert.throws(() => decode(pair.replace('019c08', '009c08'), v => published(v, 1, 2)))
  assert.throws(() => decode(pair.replace('9503016a', '95030169'), v => published(v, 1, 2)))
})

test('invalid positions, malformed metadata and error frames cannot confirm work', () => {
  assert.throws(() => received(result(delivery), 1))
  for (const [from, to] of [['1241', '1240'], ['9503019f', '9503009f'], ['0a0195', '090195'], ['019503', '419503']]) {
    assert.throws(() => received(result(delivery.replace(from, to)), 2))
  }
  assert.throws(() => committed(result(ack), 1, at))
  assert.throws(() => committed(result(ack), 0, { ...at, offset: 1 }))
  const rejected = ack.replace('09436f6d6d6974746564400364', '0852656a656374656440030000004e0141014e014202564e00036440')
  const failure = committed(result(rejected), 0, at)
  assert.equal(failure.successful, false)
  assert.equal(failure.status, 'Rejected')
  assert.equal(failure.error, 'Extend commit rejected')
  assert.throws(() => decode(rejected.replace('02564e00', '02564e01'), v => committed(v, 0, at)))
  assert.throws(() => opened(str('channel:07#NamedTopicProtocol'), 'topic'))
  assert.throws(() => opened(str('channel:7#NamedCacheProtocol'), 'topic'))
})

const long = value => ({ type: 'Long', value })
const record = (typeId, fields) => ({ type: 'UserType', typeId, version: 0, fields })
const array = (...value) => ({ type: 'Object[]', value })
const uuid = record(14, [[0, long(1n)]])
const uri = str('channel:7#NamedTopicProtocol')
const group = record(560, [[0, str('g')]])
const subscriber = record(599, [[0, int(4)], [1, int(1)], [2, uuid], [3, long(4294967300n)]])
const allocation = { type: 'List', value: [int(1)] }
const revoke = frame(7, 25, 1, [[10, int(8)]])
const reassign = frame(7, 25, 1, [[10, int(1)], [12, { ...allocation, type: 'UniformCollection', elementType: 'Integer' }]])
const confirmation = result(ack.replace('41000184', '41010184'))

// A real multiplexed connection per owner, with explicit control over which
// notifications and replies are delivered in the same read.
async function proxy (t, handler, options = {}) {
  const peers = new Set()
  const server = createServer(socket => {
    const reader = new FrameReader()
    peers.add(socket)
    socket.on('error', () => socket.destroy())
    socket.on('close', () => peers.delete(socket))
    let topic
    function handle (body) {
      const [ch, start] = prefix(body)
      const { typeId: op, fields } = raw.deserializeRaw(body.subarray(start))
      const props = new Map(fields)
      const send = (...frames) => socket.write(Buffer.concat(frames))
      const response = (value, type = 0) => frame(ch, type, ch === 0 ? 4 : topic || ch === 9 ? 1 : 10,
        [[0, props.get(0)], [3, value]])
      const reply = (value, type) => send(response(value, type))
      if (ch === 0 && op === 1) {
        const protocols = props.get(3).value.map(([name, v]) => [name.value, ...v.value])
        topic = protocols[1][0] === 'TopicServiceProtocol'
        assert.deepEqual(protocols, [['MessagingProtocol', 3, 3], ...(topic
          ? [['TopicServiceProtocol', 1, 1], ['NamedTopicProtocol', 1, 1]]
          : [['CacheServiceProtocol', 1, 1], ['NamedCacheProtocol', 11, 10]])])
        return send(frame(0, 0, 4, [[0, props.get(0)], [3, array(uuid, uuid)],
          ...(!topic ? [[6, { type: 'Map', value: [[str('NamedCacheProtocol'), int(10)]] }]] : [])]))
      }
      if (ch === 0 && op === 11) {
        assert.equal(props.get(2).value, topic ? 'TopicServiceProxy' : 'CacheServiceProxy')
        if (topic && options.reject) return send(frame(0, 12, 4, [[0, props.get(0)], [1, yes]]))
        return reply(int(9), 12)
      }
      if (ch === 0 && op === 13) return reply(int(7), 14)
      if (ch === 0 && op === 20) return
      if (!topic) {
        if (ch === 9 && op === 1) return reply(str('channel:7#NamedCacheProtocol'))
        assert.deepEqual([ch, op], [7, 21])
        return reply({ type: 'Map', value: [] })
      }
      if (ch === 9) {
        if (op === 5) return reply(uri)
        if (op === 8) return reply(array(uri, long(99n), long(512n), int(3)))
        if (op === 12) {
          assert.deepEqual(props.get(12), yes)
          assert.equal(props.get(13).value, 'g')
          return reply(array(uri, subscriber, group))
        }
      }
      handler({ socket, ch, op, props, response, send, reply })
    }
    socket.on('data', data => {
      while (data.length) {
        const { body, used } = reader.read(data)
        if (body) handle(body)
        data = data.subarray(used)
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  let session
  t.after(async () => {
    await session?.close()
    for (const peer of peers) peer.destroy()
    await new Promise(resolve => server.close(resolve))
  })
  session = await Session.connect({ transport: 'extend', address: '127.0.0.1:' + server.address().port,
    format: 'pof', plaintext: true, reconnect: true })
  return session
}

test('refused independent Topics profile leaves cache and explicit reacquisition usable', async t => {
  const options = { reject: true }
  const session = await proxy(t, assert.fail, options)
  const cache = session.getCache('data')
  const generation = session.capabilities.generation
  await assert.rejects(session.getTopic('orders'), UnsupportedOperationError)
  assert.equal(session.capabilities.negotiatedTopics, undefined)
  assert.equal(await cache.has('k'), false)
  options.reject = false
  const first = await session.getTopic('orders')
  await first.release()
  const next = await session.getTopic('orders')
  await first.release()
  assert.ok(next.active)
  assert.equal(session.capabilities.generation, generation)
  assert.equal(await cache.has('k'), false)
})

test('connector loss during allocation revokes the receipt even with the same TCP and channel', async t => {
  let revokeOnce = true
  const session = await proxy(t, ({ op, send, reply, response }) => {
    if (op === 26) return reply(result(delivery))
    assert.equal(op, 13, 'must not commit after revocation')
    if (!revokeOnce) return reply(allocation)
    revokeOnce = false
    send(revoke, reassign, response(allocation))
  })
  const topic = await session.getTopic('orders')
  const sub = await topic.createSubscriber({ group: 'g' })
  const rows = await sub.receiveBatch(2)
  assert.deepEqual(rows.map(e => e.value), [42, 43])
  await assert.rejects(sub.commit({ ...rows[0] }), TypeError)
  assert.equal((await sub.commit(rows[0])).status, 'Unowned')
  assert.deepEqual(await sub.getOwnedChannels(), new Set([1]))
  assert.equal((await sub.commit(rows[1])).successful, false)
  assert.equal(sub.closed, false)
})


test('lost commit confirmation retires only its owner and never replays queued work', async t => {
  const seen = Promise.withResolvers()
  let commits = 0
  const session = await proxy(t, ({ op, props, reply, response, send }) => {
    if (op === 26) return reply(result(delivery))
    if (op === 13) return reply(allocation)
    assert.equal(op, 17)
    assert.equal(props.get(10).value, 1)
    assert.equal(new Map(props.get(11).fields).get(0).value, 213n)
    commits++
    seen.resolve(() => send(response(confirmation)))
  })
  const topic = await session.getTopic('orders')
  const sub = await topic.createSubscriber({ group: 'g' })
  const rows = await sub.receiveBatch(2)
  const cancel = new AbortController()
  const first = assert.rejects(sub.commit(rows[0], { signal: cancel.signal }), UncertainMutationError)
  const queued = assert.rejects(sub.commit(rows[1]), e => !(e instanceof UncertainMutationError))
  const late = await seen.promise
  cancel.abort()
  late()
  await Promise.all([first, queued])
  assert.ok(sub.closed && topic.active)
  const next = await topic.createSubscriber({ group: 'g' })
  await assert.rejects(next.commit(rows[0]), TypeError)
  assert.deepEqual(await next.getOwnedChannels(), new Set([1]))
  assert.equal(commits, 1)
})

test('a positive commit is correlated to the delivery, duplicate replies are ambiguous', async t => {
  let duplicate = false
  const session = await proxy(t, ({ op, reply, response, send }) => {
    if (op === 26) return reply(result(delivery))
    if (op === 13) return reply(allocation)
    assert.equal(op, 17)
    if (duplicate) send(response(confirmation), response(confirmation))
    else reply(confirmation)
  })
  const topic = await session.getTopic('orders')
  const sub = await topic.createSubscriber({ group: 'g' })
  const [first] = await sub.receiveBatch(2)
  const value = await sub.commit(first)
  assert.equal(value.successful, true)
  assert.deepEqual(value.position, at)
  duplicate = true
  await assert.rejects(sub.commit(first), UncertainMutationError)
  assert.ok(sub.closed)
})

test('publisher admission, cancellation and bounded close keep a single dispatched batch', async t => {
  const ready = Promise.withResolvers()
  let calls = 0
  const session = await proxy(t, ({ op, props }) => {
    assert.equal(op, 7)
    assert.equal(props.get(10).value, 1)
    assert.equal(props.get(11).value.length, 2)
    calls++
    ready.resolve()
  })
  const topic = await session.getTopic('orders')
  const pub = await topic.createPublisher({ channel: 1 })
  await assert.rejects(pub.publish('x'.repeat(600)), RangeError)
  await assert.rejects(pub.publishBatch([]), RangeError)
  await assert.rejects(pub.publish(null), TypeError)
  await assert.rejects(pub.publishBatch([false, undefined]), TypeError)
  await assert.rejects(pub.publish(3, { deadline: new Date(0) }), { name: 'TimeoutError' })
  const pending = assert.rejects(pub.publishBatch([1, 2]), UncertainMutationError)
  await ready.promise
  const controller = new AbortController()
  const beforeSend = assert.rejects(pub.publish(3, { signal: controller.signal }), { name: 'AbortError' })
  controller.abort()
  await beforeSend
  assert.equal(pub.closed, false)
  await assert.rejects(pub.close({ deadline: Date.now() + 100 }), { name: 'TimeoutError' })
  await pending
  assert.ok(pub.closed && topic.active)
  assert.equal(calls, 1)
})

test('empty receive releases the gate, session close drains all readers and retires children', async t => {
  const first = Promise.withResolvers()
  const session = await proxy(t, ({ op, reply }) => {
    if (op === 13) return reply(allocation)
    assert.equal(op, 26)
    const empty = result(delivery)
    empty.fields[0][1].value = []
    reply(empty)
    first.resolve()
  })
  const topic = await session.getTopic('orders')
  const sub = await topic.createSubscriber({ group: 'g' })
  await assert.rejects(sub.receiveBatch(-1), RangeError)
  const reading = assert.rejects(sub.receive())
  const waiting = assert.rejects(sub.receive())
  await first.promise
  assert.deepEqual(await sub.getOwnedChannels(), new Set([1]))
  await session.close()
  await Promise.all([reading, waiting])
  assert.ok(sub.closed && topic.released)
})

test('early destroy notice does not complete a missing service response', async t => {
  const session = await proxy(t, ({ ch, op, socket, send }) => {
    assert.deepEqual([ch, op], [9, 3])
    send(frame(7, 4, 1, [[0, { type: 'null' }]]))
    socket.end()
  })
  const topic = await session.getTopic('orders')
  const destroyed = once(topic, 'destroyed')
  await assert.rejects(topic.destroy(), UncertainMutationError)
  await destroyed
  assert.ok(topic.destroyed)
  assert.equal(await session.getCache('data').has('k'), false)
})
