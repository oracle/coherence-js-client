/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Public JSON and POF messaging alongside internal transport checks and public v0 caches.
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { createInterface } = require('node:readline')
const { status } = require('@grpc/grpc-js')
const { once } = require('node:events')
const subscribers = require('./subscribers')
const { QueueType, Session } = require('../../lib')
const { serviceFor, RequestError } = require('../../lib/v1/transport')
const { pack, unpack } = require('../../lib/v1/protocol')

const cache = 'coherence.cache.v1.'
const queue = 'coherence.concurrent.queue.v1.'
const topic = 'coherence.topic.v1.'
const google = 'google.protobuf.'
const optional = 'coherence.common.v1.OptionalValue'
const input = createInterface({ input: process.stdin })
const responses = input[Symbol.asyncIterator]()

async function java (op, name) {
  console.log(JSON.stringify({ op, name }))
  const row = await responses.next()
  assert.ok(!row.done, 'Java peer exited early')
  return row.value
}

async function checkDeque (q, peer) {
  assert.equal(await q.peekTail(), null)
  assert.equal(await q.pollTail(), null)
  assert.equal((await q.offerTail('right')).succeeded, true)
  const left = await q.offerHead('left')
  assert.equal(left.succeeded, true)
  assert.equal(typeof left.index, 'bigint')
  assert.equal(await q.peekHead(), 'left')
  assert.equal(await q.peekTail(), 'right')
  assert.equal(await q.size(), 2)
  assert.equal(await java('Deque', q.name), 'deque')
  assert.equal(await q.pollTail(), 'back')
  assert.equal(await q.pollHead(), 'front')
  assert.equal(await q.pollTail(), null)

  const other = await peer.getDeque(q.name)
  assert.equal((await q.offerTail('middle')).succeeded, true)
  assert.equal((await other.offerHead('a')).succeeded, true)
  assert.equal((await q.offerTail('z')).succeeded, true)
  assert.equal(await other.pollTail(), 'z')
  assert.equal(await q.pollHead(), 'a')
  // Compete for one remaining element without assuming which client wins.
  const reads = await Promise.all([q.pollHead(), other.pollTail()])
  assert.ok(reads.includes('middle') && reads.includes(null))
  assert.equal(await q.isEmpty(), true)
  await other.release()
}

async function offerValue (q, value) {
  const ack = await q.offerTail(value)
  assert.equal(ack.succeeded, true)
  assert.equal(typeof ack.index, 'bigint')
}

async function checkQueueOrder (session, peer, q) {
  const { name, type } = q
  assert.equal(q, await session.getQueue(name, type))
  await assert.rejects(session.getQueue(name, type === QueueType.FIFO ? QueueType.Paged : QueueType.FIFO), /Conflicting/)
  assert.equal(await q.isReady(), true)
  assert.equal(await q.isEmpty(), true)
  assert.equal(await q.peekHead(), null)
  if (type === QueueType.Deque) {
    assert.equal(await session.getDeque(name), q)
    await checkDeque(q, peer)
  } else {
    await assert.rejects(session.getDeque(name), /Conflicting/)
    await offerValue(q, 'first')
    await offerValue(q, 'second')
    assert.equal(await q.size(), 2)
    assert.equal(await q.peekHead(), 'first')
    assert.equal(await java(type, name), 'fifo')
    assert.equal(await q.pollHead(), 'one')
    assert.equal(await q.pollHead(), 'two')
  }
  assert.equal(await q.pollHead(), null)
}

async function checkRelease (session, q) {
  const { name, type } = q
  const cancelled = { signal: AbortSignal.abort() }
  await offerValue(q, false)
  await assert.rejects(q.offerTail('unexpected', cancelled), { name: 'AbortError' })
  await assert.rejects(q.pollHead(cancelled), { name: 'AbortError' })
  if (type === QueueType.Deque) {
    await assert.rejects(q.offerHead('unexpected', cancelled), { name: 'AbortError' })
    await assert.rejects(q.pollTail(cancelled), { name: 'AbortError' })
  }
  await assert.rejects(q.clear(cancelled), { name: 'AbortError' })
  await assert.rejects(q.destroy(cancelled), { name: 'AbortError' })
  for (const value of [0, '']) await offerValue(q, value)
  assert.equal(await q.size(), 3)
  await q.release()
  assert.ok(q.released && !q.destroyed)
  const observed = await session.getQueue(name, type)
  assert.notEqual(observed, q)
  for (const value of [false, 0, '', null]) assert.equal(await observed.pollHead(), value)
  await offerValue(observed, 'clear')
  await observed.clear()
  assert.equal(await observed.isEmpty(), true)
  return observed
}

async function checkDequeStreamLoss (peer, producer, calls) {
  const previous = calls.at(-1)
  if (!previous) throw new Error('No QueueService call captured for the deque')
  const before = calls.length
  assert.equal((await producer.offerHead('retained')).succeeded, true)
  const released = once(producer, 'released', { signal: AbortSignal.timeout(10000) })
  previous.cancelWithStatus(status.CANCELLED, 'interrupt deque stream')
  await released
  assert.ok(producer.released && !producer.destroyed)
  await assert.rejects(producer.pollTail(), /no longer active/)
  const resumed = await peer.getDeque(producer.name)
  assert.equal(calls.length, before + 1)
  assert.notEqual(calls.at(-1), previous)
  assert.equal(await resumed.pollTail(), 'retained')
  assert.equal(await resumed.pollHead(), null)
}

// Capture real grpc-js streams to interrupt a service after a confirmed mutation.
function observedSession (calls, format) {
  const capture = (options, next) => {
    const call = next(options)
    calls.push(call)
    return call
  }
  return new Session({ format, callOptions: () => ({ deadline: Date.now() + 15000, interceptors: [capture] }) })
}

async function publicQueues (session) {
  const calls = []
  const peer = observedSession(calls, session.options.format)
  const result = []
  try {
    for (const type of [QueueType.FIFO, QueueType.Paged, QueueType.Deque]) {
      const name = randomUUID()
      const sibling = await session.getQueue(randomUUID())
      await offerValue(sibling, 0)
      const q = await session.getQueue(name, type)
      await checkQueueOrder(session, peer, q)
      const observed = await checkRelease(session, q)
      await offerValue(observed, 'old')
      const source = await peer.getQueue(name, type)
      assert.equal(await source.peekHead(), 'old')
      // The old stream must survive for the sibling, but a new Ensure on it
      // can return the destroyed ID. Prove the replacement reaches fresh data.
      const destroyed = once(observed, 'destroyed', { signal: AbortSignal.timeout(10000) })
      await Promise.all([source.destroy(), destroyed])
      assert.ok(source.destroyed && observed.destroyed)
      await assert.rejects(observed.peekHead(), /no longer active/)
      const producer = await peer.getQueue(name, type)
      assert.equal(await producer.pollHead(), null)
      await offerValue(producer, 'fresh')
      const replacement = await session.getQueue(name, type)
      assert.notEqual(replacement, observed)
      if (type === QueueType.Deque) {
        assert.equal(await replacement.pollTail(), 'fresh')
        assert.equal((await replacement.offerHead('')).succeeded, true)
        assert.equal(await producer.pollTail(), '')
        await checkDequeStreamLoss(peer, producer, calls)
      } else {
        assert.equal(await replacement.pollHead(), 'fresh')
        await offerValue(replacement, '')
        assert.equal(await producer.pollHead(), '')
      }
      assert.equal(await session.getQueue(sibling.name), sibling)
      assert.equal(await sibling.pollHead(), 0)
      await replacement.destroy()
      await sibling.destroy()
      result.push(type)
    }
    return result
  } finally {
    await peer.close()
  }
}

async function queues (session, codec) {
  let service = serviceFor(session, 'QueueService')
  const ensure = async (name, type) => {
    const result = await service.request('EnsureQueue', undefined, pack(queue + 'EnsureQueueRequest', { queue: name, type }))
    assert.ok(result.target)
    return result.target
  }
  async function offer (id, op, value) {
    const reply = await service.request(op, id, pack(google + 'BytesValue', { value: codec.serialize(value) }))
    const result = unpack(queue + 'QueueOfferResult', reply.message)
    assert.equal(result.succeeded, true)
    assert.equal(typeof result.index, 'string')
  }
  async function read (id, op, value) {
    const result = unpack(optional, (await service.request(op, id)).message)
    assert.equal(result.present, value !== undefined)
    if (result.present) assert.deepEqual(codec.deserialize(result.value), value)
  }

  // Only re-open after a known success. A lost reply would be ambiguous.
  const retained = randomUUID()
  await offer(await ensure(retained, 'Queue'), 'OfferTail', 'once')
  service.close()
  service = serviceFor(session, 'QueueService')
  const reopened = await ensure(retained, 'Queue')
  await read(reopened, 'PollHead', 'once')
  await read(reopened, 'PollHead')
  assert.equal(await service.request('Destroy', reopened), undefined)

  const kinds = ['Queue', 'Deque', 'PagedQueue']
  for (const kind of kinds) {
    const name = randomUUID()
    const id = await ensure(name, kind)
    if (kind === 'Queue') await assert.rejects(ensure(name, 'Deque'), RequestError)
    await read(id, 'PeekHead')
    if (kind === 'Deque') {
      await offer(id, 'OfferTail', 'right')
      await offer(id, 'OfferHead', 'left')
      await read(id, 'PeekTail', 'right')
      assert.equal(await java(kind, name), 'deque')
      await read(id, 'PollTail', 'back')
      await read(id, 'PollHead', 'front')
    } else {
      await offer(id, 'OfferTail', 'first')
      await offer(id, 'OfferTail', 'second')
      await read(id, 'PeekHead', 'first')
      assert.equal(await java(kind, name), 'fifo')
      await read(id, 'PollHead', 'one')
      await read(id, 'PollHead', 'two')
    }
    await read(id, 'PollHead')
    for (const value of [false, 0, '']) await offer(id, 'OfferTail', value)
    for (const value of [false, 0, '', undefined]) await read(id, 'PollHead', value)
    assert.equal(await service.request('Destroy', id), undefined)
  }
  return kinds
}

function position (value) {
  const { page, offset } = unpack(topic + 'PagedPosition', value.position)
  assert.equal(typeof page, 'string')
  return page + '/' + offset
}

async function publishToJava (session, batch) {
  const name = randomUUID()
  const handle = await session.getTopic(name)
  assert.equal(await session.getTopic(name), handle)
  assert.equal(await java('group', name), 'ready')
  const publisher = await handle.createPublisher({ channel: 0 })
  assert.equal(typeof publisher.publisherId, 'bigint')
  assert.equal(typeof publisher.maxBatchSize, 'bigint')
  assert.ok(publisher.channelCount > 0)
  await assert.rejects(publisher.publish('invalid', { channel: publisher.channelCount }), RangeError)
  const sibling = await handle.createPublisher()
  await sibling.close()
  assert.ok(sibling.closed && !publisher.closed && handle.active)
  const results = batch
    ? [await publisher.publishBatch(['first', 'second'])]
    : await Promise.all([publisher.publish('first'), publisher.publish('second', { channel: 0 })])
  const positions = results.flatMap(result => {
    assert.ok(result.successful && !result.topicFull)
    assert.equal(result.confirmedCount, result.submittedCount)
    assert.equal(result.acceptedCount, result.submittedCount)
    assert.equal(result.channel, 0)
    assert.ok(Number.isInteger(result.remainingCapacity))
    return result.statuses.map(row => {
      assert.equal(row.status, 'accepted')
      assert.equal(typeof row.position.page, 'bigint')
      return row.position.page + '/' + row.position.offset
    })
  })
  assert.equal(new Set(positions).size, 2)
  await handle.release()
  assert.ok(handle.released && publisher.closed)
  assert.deepEqual((await java('consume', name)).split(' '), positions)
  const fresh = await session.getTopic(name)
  assert.notEqual(fresh, handle)
  await fresh.destroy()
  assert.ok(fresh.destroyed)
  return positions
}

async function topicStreamLoss (format) {
  const calls = []
  const session = observedSession(calls, format)
  try {
    const name = randomUUID()
    const original = await session.getTopic(name)
    assert.equal(await java('group', name), 'ready')
    const publisher = await original.createPublisher()
    const first = await publisher.publish('first')
    assert.ok(first.successful)
    assert.equal(calls.length, 2)
    const released = once(original, 'released', { signal: AbortSignal.timeout(10000) })
    calls[0].cancelWithStatus(status.CANCELLED, 'interrupt topic stream')
    await released
    assert.ok(publisher.closed && !original.destroyed)
    const fresh = await session.getTopic(name)
    const next = await fresh.createPublisher()
    assert.equal(calls.length, 4)
    const second = await next.publish('second')
    assert.ok(second.successful)
    const positions = [first, second].map(result => {
      const { page, offset } = result.statuses[0].position
      return page + '/' + offset
    })
    assert.deepEqual((await java('consume', name)).split(' '), positions)
    await next.close()
    await fresh.destroy()
    return positions
  } finally {
    await session.close()
  }
}

async function peerDestroy (session) {
  const peer = new Session({ format: session.options.format })
  try {
    const handle = await session.getTopic(randomUUID())
    assert.equal(await java('group', handle.name), 'ready')
    const publisher = await handle.createPublisher({ channel: 1 })
    const result = await publisher.publish('nonzero')
    assert.ok(result.successful)
    assert.equal(result.channel, 1)
    const remote = await peer.getTopic(handle.name)
    const notification = once(handle, 'destroyed', { signal: AbortSignal.timeout(10000) })
    const [, [destroyed]] = await Promise.all([remote.destroy(), notification])
    assert.equal(destroyed, handle)
    assert.ok(publisher.closed && handle.destroyed)
    await assert.rejects(publisher.publish('retired'), /closed/)
    const replacement = await session.getTopic(handle.name)
    assert.notEqual(replacement, handle)
    await replacement.destroy()
  } finally {
    await peer.close()
  }
}

async function publicPublishers (session) {
  const sibling = await session.getQueue(randomUUID())
  try {
    assert.ok((await sibling.offerTail(0)).succeeded)
    if (process.argv[2] === 'absent') {
      await assert.rejects(session.getTopic(randomUUID()),
        e => e.code === status.FAILED_PRECONDITION && /TopicService/.test(e.details))
      return 'FAILED_PRECONDITION'
    }
    await peerDestroy(session)
    const resumed = await topicStreamLoss(session.options.format)
    return { remoteDestroy: true, resumed, batch: await publishToJava(session, true), single: await publishToJava(session, false) }
  } finally {
    assert.equal(await sibling.pollHead(), 0)
    await sibling.destroy()
  }
}

async function topics (session, codec) {
  const service = serviceFor(session, 'TopicService')
  async function ensure (name) {
    const reply = await service.request('EnsureTopic', undefined, pack(topic + 'EnsureTopicRequest', { topic: name }))
    assert.ok(reply.target)
  }
  async function destroy (kind, value) {
    const type = kind === 'Topic' ? 'StringValue' : 'Int32Value'
    const reply = await service.request('Destroy' + kind, undefined, pack(google + type, { value }))
    unpack(google + 'Empty', reply.message)
  }

  const name = randomUUID()
  if (process.argv[2] === 'absent') {
    await assert.rejects(ensure(name), e => e.code === status.FAILED_PRECONDITION && /TopicService/.test(e.details))
    return { topic: 'FAILED_PRECONDITION' }
  }
  await ensure(name)
  assert.equal(await java('group', name), 'ready')
  const publisher = await service.request('EnsurePublisher', undefined, pack(topic + 'EnsurePublisherRequest', { topic: name }))
  const pub = unpack(topic + 'EnsurePublisherResponse', publisher.message)
  assert.ok(pub.proxyId && pub.channelCount > 0)
  const values = ['first', 'second'].map(v => codec.serialize(v))
  const batch = await service.request('Publish', pub.proxyId, pack(topic + 'PublishRequest', { channel: 0, values }))
  const result = unpack(topic + 'PublishResult', batch.message)
  assert.equal(result.status, 'Success')
  assert.equal(result.acceptedCount, 2)
  assert.equal(result.channel, 0)
  const published = result.valueStatus.map(item => {
    assert.equal(item.state, 'position')
    return position(item.position)
  })
  assert.equal(new Set(published).size, 2)
  assert.deepEqual((await java('consume', name)).split(' '), published)
  await destroy('Publisher', pub.proxyId)
  await destroy('Topic', name)

  const other = randomUUID()
  await ensure(other)
  const subscriber = await service.request('EnsureSimpleSubscriber', undefined,
    pack(topic + 'EnsureSimpleSubscriberRequest', { topic: other, subscriberGroup: 'python', completeOnEmpty: true }))
  const id = unpack(topic + 'EnsureSubscriberResponse', subscriber.message).proxyId
  assert.ok(id)
  const committed = (await java('publish', other)).split(' ')
  assert.equal(committed.length, 2)
  for (const value of ['one', 'two', undefined]) {
    const reply = await service.request('SimpleReceive', id, pack(topic + 'SimpleReceiveRequest', { maxMessages: 1 }))
    const received = unpack(topic + 'SimpleReceiveResponse', reply.message)
    assert.equal(received.status, 'ReceiveSuccess')
    assert.equal(received.values.length, value ? 1 : 0)
    if (!value) break
    const row = received.values[0]
    assert.equal(row.channel, 0)
    const expected = committed[value === 'one' ? 0 : 1]
    assert.equal(position(row.position), expected)
    assert.equal(codec.deserialize(row.value), value)
    const commit = await service.request('CommitPosition', id,
      pack(topic + 'ChannelAndPosition', { channel: row.channel, position: row.position }))
    const ack = unpack(topic + 'CommitResponse', commit.message)
    assert.equal(ack.status, 'Committed')
    assert.ok(!ack.error)
    assert.equal(ack.channel, row.channel)
    assert.equal(position(ack.position), expected)
  }
  assert.equal(await java('remaining', other), '0')
  await destroy('Subscriber', id)
  await destroy('Topic', other)
  return { topic: 'ok', published, committed }
}

async function check (format) {
  const session = new Session({ format })
  try {
    const name = randomUUID()
    const v0 = session.getCache(name)
    const codec = v0.getSerializer()
    await v0.set('a', 'v0')
    await v0.set('b', 'other')
    const service = serviceFor(session, 'CacheService')
    const { target } = await service.request('EnsureCache', undefined, pack(cache + 'EnsureCacheRequest', { cache: name }))
    assert.ok(target)
    async function get (key) {
      const reply = await service.request('Get', target, pack(google + 'BytesValue', { value: codec.serialize(key) }))
      const result = unpack(optional, reply.message)
      return result.present ? codec.deserialize(result.value) : undefined
    }
    assert.deepEqual(await Promise.all(['b', 'missing', 'a'].map(get)), ['other', undefined, 'v0'])
    const kinds = await queues(session, codec)
    const recovered = await publicQueues(session)
    const publisher = await publicPublishers(session)
    const subscriber = process.argv[2] === 'absent'
      ? undefined : await subscribers(calls => observedSession(calls, format), java)
    const messages = await topics(session, codec)
    await v0.set('a', 'after')
    assert.equal(await get('a'), 'after')
    assert.equal(await v0.get('a'), 'after')
    await v0.destroy()
    console.log(JSON.stringify({ scenario: 'messaging', protocol: 'v1', format, kinds, recovered, publisher, subscriber, ...messages, cacheReuse: true }))
  } finally {
    await session.close()
  }
}

async function main () {
  if (process.argv[3] === 'portable') {
    const portable = require('./portable-messaging')
    const result = await portable(java, process.argv[2] !== 'absent')
    console.log(JSON.stringify({ scenario: 'portableMessaging', protocol: 'v1', format: 'pof', ...result }))
    return
  }
  await check('json')
  await check('pof')
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => input.close())
