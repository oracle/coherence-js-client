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
const { Session, QueueType, UnsupportedOperationError, UncertainMutationError } = require('../../lib')
const { PofSerializer } = require('../../lib/pof')
const { binary, frame, FrameReader, prefix } = require('../../lib/internal/extend/protocol')
const { offered, element, queueKey } = require('../../lib/internal/extend/queue-wire')

const hex = value => Buffer.from(value, 'hex')
const empty = '158a0d010042ffffffffffffffffff0140'
const ok = '15890d01004200016a40'
const value = '15428180808080808020'

// Stock CE 26.10 vectors shared with coherence-go-client #471.
test('QueueKey uses the boxed name hash for partitioning and exact signed Long hints', () => {
  const head = 9223372036854775807n
  const key = '0ddbe7ed5c15880d000041bba1d6950d0142'
  assert.deepEqual(queueKey('fifo', head), hex(key + 'bfffffffffffffffff0140'))
  assert.deepEqual(queueKey('fifo', -head - 1n), hex(key + 'ffffffffffffffffff0140'))
})

test('strict offer status keeps zero and negative indexes and never infers a missing success', () => {
  assert.deepEqual(offered(hex(ok)), { succeeded: true, index: 0n })
  assert.deepEqual(offered(hex('15890d01004240016a40')), { succeeded: true, index: -1n })
  assert.deepEqual(offered(hex('15890d01004201016b40')), { succeeded: false, reason: 'capacity' })
  assert.deepEqual(offered(hex('15890d01004201016c40')), { succeeded: false, reason: 'rejected' })
  for (const s of ['15890d01004200016940', '15890d01004200016d40', '15890d010042ffffffffffffffffff01016a40',
    ok + '40', '15890d02004200016a40', '15890d01004100016a40', '15890d0100420040', '15890d01004200016a026440']) {
    assert.throws(() => offered(hex(s)))
  }
  for (let i = 0; i < ok.length; i += 2) assert.throws(() => offered(hex(ok.slice(0, i))))
})

test('only the empty sentinel can omit the element and no element can be null', () => {
  assert.equal(element(hex(empty)), null)
  for (const id of ['00', '40']) {
    const s = '158a0d010042' + id + '014c0a' + value + '40'
    assert.deepEqual(element(hex(s)).toBuffer(), hex(value))
    for (let i = 0; i < s.length; i += 2) assert.throws(() => element(hex(s.slice(0, i))))
  }
  for (const s of [empty + '40', '158a0d0100420040', '158a0d01004200014c02156440',
    '158a0d01004200014c011540', '158a0d010042ffffffffffffffffff01014c0315410040']) {
    assert.throws(() => element(hex(s)))
  }
})

const name = 'fifo'
const spec = { name, type: QueueType.FIFO }
const options = port => ({ transport: 'extend', address: '127.0.0.1:' + port, plaintext: true, format: 'pof' })

test('reject ambiguous or unsupported declarations before dialing and preserve gRPC defaults', async () => {
  for (const verifiedQueues of [null, spec, [null], [spec, spec], [{ ...spec, expiry: 1 }],
    [{ ...spec, ttl: true }], [{ ...spec, name: ' ' }], [{ ...spec, name: '\ud800' }], [{ name }],
    [{ ...spec, type: QueueType.Paged }]]) {
    await assert.rejects(Session.connect({ ...options(1), verifiedQueues }),
      e => e instanceof TypeError || e instanceof UnsupportedOperationError)
  }
  await assert.rejects(Session.connect({ transport: 'grpc', verifiedQueues: [spec] }), TypeError)
  const session = await Session.connect()
  try {
    assert.equal(session.transport, 'grpc')
    assert.equal(session.options.format, 'json')
    assert.equal(session.capabilities.configuredCacheProtocol, 'v0')
  } finally { await session.close() }
})

const raw = new PofSerializer()
const int = value => ({ type: 'Integer', value })
const boolean = value => ({ type: 'Boolean', value })
const uuid = { type: 'UserType', typeId: 14, version: 0, fields: [[0, { type: 'Long', value: 1n }]] }
const close = frame(0, 20, 4, [[0, int(7)], [1, { type: 'null' }]])

// A dedicated peer per acquisition. All accept the same numeric channel ID.
async function open (t, handler, verifiedQueues = [spec]) {
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy())
    const reader = new FrameReader()
    function handle (body) {
      const [ch, start] = prefix(body)
      const { typeId, fields } = raw.deserializeRaw(body.subarray(start))
      const props = new Map(fields)
      const send = (...frames) => socket.write(Buffer.concat(frames))
      const response = (value, type = 0) => frame(ch, type, ch === 0 ? 4 : ch === 9 ? 1 : 10,
        [[0, props.get(0)], [3, value], ...(ch === 0 && typeId === 1 ? [[6, { type: 'Map', value: [[{ type: 'String', value: 'NamedCacheProtocol' }, int(10)]] }]] : [])])
      const reply = (value, type) => send(response(value, type))
      if (ch === 0 && typeId === 1) return reply({ type: 'Object[]', value: [uuid, uuid] })
      if (ch === 0 && typeId === 11) return reply(int(9), 12)
      if (ch === 0 && typeId === 13) return reply(int(7), 14)
      if (ch === 9 && typeId === 1) return reply({ type: 'String', value: 'channel:7#NamedCacheProtocol' })
      const processor = ch === 7 && typeId === 53 ? props.get(2) : undefined
      handler({ op: processor?.typeId ?? typeId, processor, props, send, response, reply, socket })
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
  const session = await Session.connect({ ...options(server.address().port), verifiedQueues,
    keyAssociation () { throw new Error('application key callback must not receive QueueKeys') } })
  t.after(async () => {
    await session.close()
    await new Promise(resolve => server.close(resolve))
  })
  return session
}

function withProbes (handler) {
  return message => {
    if (message.op === 792) return message.reply(binary(hex('154a00')))
    if (message.op === 846) return message.reply(binary(hex(empty)))
    handler(message)
  }
}

test('exact owned declarations reserve names, isolate operations and enforce TTL opt-in', async t => {
  const declared = [{ ...spec }]
  const session = await open(t, withProbes(() => assert.fail('unexpected request')), declared)
  declared[0].expiry = true
  declared[0].name = 'changed'
  assert.ok(session.capabilities.operations.includes('getQueue'))
  assert.ok(!session.capabilities.operations.includes('getDeque'))
  assert.throws(() => session.getMap(name), UnsupportedOperationError)
  await assert.rejects(session.getQueue('changed'), UnsupportedOperationError)
  await assert.rejects(session.getQueue(name, QueueType.Paged), UnsupportedOperationError)
  await assert.rejects(session.getDeque(name), UnsupportedOperationError)
  const queue = await session.getQueue(name)
  assert.equal(queue.offerHead, undefined)
  assert.equal(Reflect.set(queue, 'name', 'other'), false)
  await assert.rejects(queue.isReady(), UnsupportedOperationError)
  await assert.rejects(queue.offerTailWithExpiry(1, -1), UnsupportedOperationError)
  await assert.rejects(queue.offerTail(null), TypeError)
  await assert.rejects(queue.offerTail(undefined), TypeError)
  await assert.rejects(queue.pollHead({ deadline: 0 }), { name: 'TimeoutError' })
  await session.close()
  assert.ok(queue.released)
})

test('index evidence and read probe are both mandatory, failed openings leave no aliases', async t => {
  const replies = ['154a01', '1564', '154100', '154a00', '154a00']
  let peek = 0
  const session = await open(t, ({ op, reply }) => {
    if (op === 792) return reply(binary(hex(replies.shift())))
    assert.equal(op, 846)
    reply(binary(hex(++peek === 1 ? '1564' : empty)))
  })
  for (let i = 0; i < 3; ++i) await assert.rejects(session.getQueue(name), UnsupportedOperationError)
  await assert.rejects(session.getQueue(name))
  assert.ok((await session.getQueue(name)).active)
  assert.equal(peek, 2)
})

test('deque offers use v2 TTL and refusals never trigger a second send', async t => {
  let count = 0
  const session = await open(t, withProbes(({ op, processor, reply }) => {
    assert.equal(op, 845)
    assert.equal(processor.version, 2)
    const props = new Map(processor.fields)
    assert.deepEqual(props.get(1), { type: 'null' })
    assert.deepEqual(props.get(2), count ? undefined : { type: 'Long', value: 2147483647n })
    reply(binary(hex(++count === 1 ? '15890d01004201016c40' : ok)))
  }), [{ name, type: QueueType.Deque, expiry: true }])
  const q = await session.getDeque(name)
  for (const ttl of [-2, 1.1, 2147483648, NaN]) await assert.rejects(q.offerTailWithExpiry(1, ttl), RangeError)
  assert.deepEqual(await q.offerHeadWithExpiry('s', 2147483647), { succeeded: false, reason: 'rejected' })
  assert.ok((await q.offerTailWithExpiry(false, 0)).succeeded)
  assert.equal(count, 2)
})

test('a queued cancellation is local, then a close before dispatch prevents stale name-based destroy', async t => {
  const blocked = Promise.withResolvers()
  const session = await open(t, withProbes(message => {
    assert.equal(message.op, 1)
    blocked.resolve(message)
  }))
  const queue = await session.getQueue(name)
  const size = assert.rejects(queue.size(), e => !(e instanceof UncertainMutationError))
  const { send, response } = await blocked.promise
  const controller = new AbortController()
  const skipped = assert.rejects(queue.pollHead({ signal: controller.signal }), { name: 'AbortError' })
  controller.abort()
  await skipped
  const stale = assert.rejects(queue.destroy(), e => !(e instanceof UncertainMutationError))
  send(response(int(1)), close)
  await Promise.all([size, stale])
  assert.ok(queue.destroyed)
  const next = await session.getQueue(name)
  await queue.release()
  assert.equal(await session.getQueue(name), next)
  assert.ok(next.active)
})

for (const outcome of ['ack', 'disconnect', 'false', 'wrong-id']) {
  test('destroy still needs a matching service reply after peer close / ' + outcome, async t => {
    const pending = Promise.withResolvers()
    const session = await open(t, withProbes(message => {
      assert.equal(message.op, 2)
      assert.equal(message.props.get(1).value, name)
      message.send(close)
      pending.resolve(message)
    }))
    const queue = await session.getQueue(name)
    const retired = once(queue, 'destroyed')
    const destroy = queue.destroy()
    const result = outcome === 'ack' ? destroy : assert.rejects(destroy, UncertainMutationError)
    const { socket, reply, send } = await pending.promise
    await retired
    await assert.rejects(session.getQueue(name), /active/)
    if (outcome === 'disconnect') socket.destroy()
    else if (outcome === 'wrong-id') send(frame(9, 0, 1, [[0, { type: 'Long', value: 99n }], [3, boolean(true)]]))
    else reply(boolean(outcome === 'ack'))
    await result
    assert.ok((await session.getQueue(name)).active)
  })
}
