/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter, getEventListeners } = require('node:events')
const { mock } = require('node:test')
const { setImmediate: tick } = require('node:timers/promises')
const { beforeEach, afterEach, describe, it } = require('mocha')
const { Session, util } = require('../lib')
const protocol = require('../lib/v1/protocol')
const { pack, unpack } = protocol
const wire = 'coherence.topic.v1.'
const google = 'google.protobuf.'
const codec = util.SerializerRegistry.instance().serializer('json')
const id64 = '9007199254740993'

function accepted (offset = 0, page = id64) {
  return { position: { position: pack(wire + 'PagedPosition', { page, offset }) } }
}

function delivery (value = 'one', extra = {}) {
  return encodedDelivery(codec.serialize(value), extra)
}

function encodedDelivery (value, extra = {}) {
  return { channel: 4, ...accepted(1), value,
    timestamp: { seconds: '1700000000', nanos: 123000000 }, ...extra }
}

function ack (valueStatus = [accepted()], extra = {}) {
  return pack(wire + 'PublishResult', { valueStatus, acceptedCount: valueStatus.length, remainingCapacity: 23, ...extra })
}

class TopicStream extends EventEmitter {
  calls = []
  cancelled = 0
  writable = true

  write ({ id, init, message }) {
    if (init) this.init = init
    else this.calls.push({ id, ...unpack(wire + 'TopicServiceRequest', message) })
    return this.writable
  }

  constructor (format) {
    super()
    this.format = format
  }

  cancel () { this.cancelled++ }

  start () {
    assert.equal(this.init.protocol, 'TopicService')
    assert.equal(this.init.format, this.format)
    assert.equal(this.init.scope, 'tenant')
    this.emit('data', { id: '1', response: 'init', init: { protocolVersion: 1 } })
  }

  last (op) {
    const row = this.calls.at(-1)
    assert.equal(row?.type, op)
    return row.id
  }

  reply (id, proxyId, message, type = 'Message') {
    this.emit('data', { id, response: 'message', message: pack(wire + 'TopicServiceResponse', { type, proxyId, message }) })
  }

  event (id, type) {
    const name = type === 'TopicDestroyed' ? 'NamedTopicEvent' : 'PublisherEvent'
    this.reply('0', id, pack(wire + name, { type }), 'Event')
  }

  subscriberEvent (type, id = 11) {
    this.reply('0', id, pack(wire + 'SubscriberEvent', { type }), 'Event')
  }

  receive (values, status = 'ReceiveSuccess') {
    this.answer('SimpleReceive', 11, pack(wire + 'SimpleReceiveResponse', { values, status }))
  }

  commit (extra = {}) {
    this.answer('CommitPosition', 11, pack(wire + 'CommitResponse', { channel: 4, ...accepted(1), ...extra }))
  }

  end (id) { this.emit('data', { id, response: 'complete' }) }
  fail (id) { this.emit('data', { id, response: 'error', error: { message: 'denied' } }) }

  answer (op, target, message) {
    const id = this.last(op)
    this.reply(id, target, message)
    this.end(id)
  }

  publish (payload = ack()) { this.answer('Publish', 9, payload) }
  empty (op) { this.answer(op, 0, pack(google + 'Empty', {})) }

  topic () {
    this.start()
    this.answer('EnsureTopic', 8)
  }

  async publisher (extra = {}) {
    this.topic()
    await tick()
    this.answer('EnsurePublisher', 0, pack(wire + 'EnsurePublisherResponse',
      { channelCount: 17, proxyId: 9, publisherId: id64, maxBatchSize: '65536', ...extra }))
  }
}

async function readOne ({ sub, stream }) {
  const row = sub.receive()
  stream.receive([delivery()])
  return row
}

describe('Topics', () => {
  let session, streams, openStream

  beforeEach(() => {
    session = new Session({ scope: 'tenant' })
    streams = []
    openStream = mock.method(protocol, 'openStream', () => {
      const stream = new TopicStream(session.options.format)
      streams.push(stream)
      return stream
    })
  })

  afterEach(async () => {
    await session.close()
    openStream.mock.restore()
    for (const s of streams) assert.equal(s.cancelled, 1)
  })

  async function open () {
    const pending = session.getTopic('orders')
    streams.at(-1).topic()
    return pending
  }

  async function child (parent, options) {
    const pending = parent.createPublisher(options)
    const stream = streams.at(-1)
    await stream.publisher()
    return { publisher: await pending, stream }
  }

  it('shares topic acquisition, with independent budgets and a fresh call after the last cancellation', async () => {
    const a = new AbortController()
    const cancelled = session.getTopic('orders', { signal: a.signal })
    const other = session.getTopic('orders')
    a.abort()
    await assert.rejects(cancelled, { name: 'AbortError' })
    assert.equal(streams.length, 1)
    streams[0].topic()
    const handle = await other
    assert.equal(handle, await session.getTopic('orders'))
    assert.equal(getEventListeners(a.signal, 'abort').length, 0)
    assert.equal(unpack(wire + 'EnsureTopicRequest', streams[0].calls[0].message).topic, 'orders')
    await handle.release()
    const b = new AbortController()
    const abandoned = session.getTopic('orders', { signal: b.signal })
    b.abort()
    assert.equal(streams[1].cancelled, 1)
    await assert.rejects(abandoned, { name: 'AbortError' })
    assert.ok((await open()).active)
  })

  it('rejects invalid options and cancelled calls before connecting', async () => {
    await assert.rejects(session.getTopic('  '), /name/)
    await assert.rejects(session.getTopic('orders', { signal: AbortSignal.abort() }), { name: 'AbortError' })
    for (const deadline of [new Date(0), new Date(Number.NaN)]) {
      await assert.rejects(session.getTopic('orders', { deadline }), /deadline/)
    }
    assert.equal(streams.length, 0)
    const handle = await open()
    await assert.rejects(handle.createPublisher({ channel: -1 }), RangeError)
    await assert.rejects(handle.destroy({ signal: AbortSignal.abort() }), { name: 'AbortError' })
    assert.ok(handle.active)
    assert.equal(streams.length, 1)
  })

  it('isolates denied, out-of-range and retired child opens', async () => {
    const handle = await open()
    const denied = handle.createPublisher()
    streams[1].topic()
    await tick()
    streams[1].fail(streams[1].last('EnsurePublisher'))
    await assert.rejects(denied, /denied/)
    const invalid = handle.createPublisher({ channel: 17 })
    await streams[2].publisher()
    await assert.rejects(invalid, RangeError)
    const retired = handle.createPublisher()
    streams[3].topic()
    await tick()
    streams[3].event(9, 'PublisherDestroyed')
    await assert.rejects(retired, /retired/)
    assert.ok(handle.active)
    const pending = handle.createPublisher()
    await handle.release()
    await assert.rejects(pending, /closed/)
  })

  it('uses the publisher proxy for one channel per ordered batch and keeps exact 64-bit fields', async () => {
    const { publisher, stream } = await child(await open(), { channel: 3 })
    assert.equal(publisher.publisherId, BigInt(id64))
    assert.equal(publisher.channelCount, 17)
    assert.equal(publisher.maxBatchSize, 65536n)
    assert.equal(publisher.channel, 3)
    const first = publisher.publishBatch([false, 0, ''])
    const data = { id: 7 }
    const second = publisher.publish(data, { channel: 0 })
    data.id = 12
    const id = stream.last('Publish')
    const sent = stream.calls.at(-1)
    assert.equal(sent.proxyId, 9)
    const request = unpack(wire + 'PublishRequest', sent.message)
    assert.equal(request.channel, 3)
    assert.deepEqual(request.values.map(v => codec.deserialize(v)), [false, 0, ''])
    stream.reply(id, 9, ack([accepted(), accepted(1), accepted(2)], { channel: 3 }))
    await tick()
    assert.equal(stream.last('Publish'), id)
    stream.end(id)
    const result = await first
    assert.ok(result.successful)
    assert.equal(result.remainingCapacity, 23)
    assert.deepEqual(result.statuses[2].position, { page: BigInt(id64), offset: 2 })
    const next = unpack(wire + 'PublishRequest', stream.calls.at(-1).message)
    assert.equal(next.channel, 0)
    assert.deepEqual(codec.deserialize(next.values[0]), { id: 7 })
    stream.publish()
    assert.ok((await second).successful)
  })

  it('keeps error slots and positions on partial acceptance and exposes a full topic without retrying', async () => {
    const { publisher, stream } = await child(await open())
    const call = publisher.publishBatch(['first', 'bad', 'third', 'last'])
    const detail = Buffer.from([3, 4])
    stream.publish(ack([accepted(), { error: { message: 'invalid', error: detail } }, accepted(1)],
      { status: 'TopicFull', remainingCapacity: 0 }))
    assert.deepEqual(await call, {
      successful: false, submittedCount: 4, acceptedCount: 3, confirmedCount: 2,
      channel: 0, remainingCapacity: 0, topicFull: true, statuses: [
        { status: 'accepted', position: { page: BigInt(id64), offset: 0 } },
        { status: 'error', message: 'invalid', detail },
        { status: 'accepted', position: { page: BigInt(id64), offset: 1 } },
        { status: 'unreported' }
      ]
    })
    for (const status of ['TopicFull', 'Success']) {
      const empty = publisher.publish('value')
      stream.publish(ack([], { status }))
      const result = await empty
      assert.equal(result.successful, false)
      assert.equal(result.topicFull, status === 'TopicFull')
      assert.equal(result.statuses[0].status, 'unreported')
    }
    const failed = publisher.publish('value')
    stream.publish(ack([{ error: { message: 'rejected' } }]))
    assert.equal((await failed).successful, false)
    assert.equal(stream.calls.filter(c => c.type === 'Publish').length, 4)
  })

  it('rejects malformed acknowledgements, missing data, wrong targets and a late terminal Error', async () => {
    const { publisher, stream } = await child(await open())
    for (const bad of [ack([], { channel: 1 }), ack([], { status: 42 }), ack([], { acceptedCount: -1 }),
      ack([accepted()], { acceptedCount: 0 }), ack([accepted(), accepted(1)]), ack([{}]),
      ack([accepted(-1)]), ack([accepted(0, '-1')]), ack([{ position: { position: ack() } }])]) {
      const call = publisher.publish('one')
      stream.publish(bad)
      await assert.rejects(call, /Invalid|Inconsistent|Missing|Expected/)
    }
    const empty = publisher.publish(1)
    stream.end(stream.last('Publish'))
    await assert.rejects(empty, /Expected/)
    const wrong = publisher.publish(2)
    stream.answer('Publish', 10, ack())
    await assert.rejects(wrong, /proxy ID/)
    const pending = publisher.publish(3)
    const id = stream.last('Publish')
    stream.reply(id, 9, ack())
    stream.fail(id)
    await assert.rejects(pending, /denied/)
  })

  it('bounds inputs and never sends invalid, cancelled or expired values', async () => {
    const { publisher, stream } = await child(await open())
    for (const value of [null, undefined, Number.NaN, { toJSON: () => null }]) {
      await assert.rejects(publisher.publish(value), TypeError)
    }
    for (const values of [[], new Array(65537), 'text', ['a'.repeat(16 * 1024 * 1024)]]) {
      await assert.rejects(publisher.publishBatch(values), RangeError)
    }
    for (const channel of [-1, 0.5, 17, Number.NaN]) {
      await assert.rejects(publisher.publish(1, { channel }), RangeError)
    }
    await assert.rejects(publisher.publish(1, { deadline: 0 }), /deadline/)
    await assert.rejects(publisher.publish(1, { signal: AbortSignal.abort() }), { name: 'AbortError' })
    assert.equal(stream.calls.length, 2)
  })

  it('cancels waiting and dispatched work independently and discards ambiguous late replies', async () => {
    const { publisher, stream } = await child(await open())
    const a = new AbortController()
    const b = new AbortController()
    const first = publisher.publish('dispatched', { signal: a.signal })
    const id = stream.last('Publish')
    const waiting = publisher.publish('waiting', { signal: b.signal })
    const expired = publisher.publish('expired', { deadline: Date.now() + 30 })
    b.abort()
    await assert.rejects(waiting, { name: 'AbortError' })
    await assert.rejects(expired, /deadline/)
    a.abort()
    await assert.rejects(first, { name: 'AbortError' })
    const fresh = publisher.publish('next')
    stream.reply(id, 9, ack())
    stream.end(id)
    stream.publish(ack([accepted(12)]))
    assert.equal((await fresh).statuses[0].position.offset, 12)
    assert.equal(stream.calls.filter(c => c.type === 'Publish').length, 2)
    for (const c of [a, b]) assert.equal(getEventListeners(c.signal, 'abort').length, 0)
  })

  it('bounds concurrent submissions and drains them before closing the publisher', async () => {
    const parent = await open()
    const { publisher, stream } = await child(parent)
    const pending = Array.from({ length: 256 }, (_, i) => publisher.publish(i))
    await assert.rejects(publisher.publish(256), /Too many/)
    const closing = publisher.close()
    await assert.rejects(publisher.publish(257), /closed/)
    for (const item of pending) {
      stream.publish()
      assert.ok((await item).successful)
    }
    await tick()
    const id = stream.last('DestroyPublisher')
    assert.equal(unpack(google + 'Int32Value', stream.calls.at(-1).message).value, 9)
    stream.event(9, 'PublisherReleased')
    stream.reply(id, 0, pack(google + 'Empty', {}))
    await tick()
    assert.equal(stream.cancelled, 0)
    stream.end(id)
    await closing
    await publisher.close()
    assert.ok(parent.active && publisher.closed)
  })

  it('retires a lost stream without replay and leaves a sibling with the same ID active', async () => {
    const parent = await open()
    const first = await child(parent)
    const sibling = await child(parent)
    const sent = first.publisher.publish(1)
    const pending = first.publisher.publish(2)
    first.stream.emit('error', new Error('lost'))
    await Promise.all([assert.rejects(sent, /lost/), assert.rejects(pending, /closed/)])
    assert.ok(first.publisher.closed)
    first.stream.event(8, 'TopicDestroyed')
    const next = sibling.publisher.publish(3)
    sibling.stream.event(10, 'PublisherDestroyed')
    sibling.stream.event(9, 'PublisherChannelsFreed')
    sibling.stream.publish()
    assert.ok((await next).successful)
    assert.equal(first.stream.calls.length, 3)
    assert.equal(sibling.stream.calls.length, 3)
    assert.equal(streams.length, 3)
  })

  it('requires a correlated terminal despite child retirement, and rejects queued work', async () => {
    const { publisher, stream } = await child(await open())
    const sent = publisher.publish(1)
    const pending = publisher.publish(2)
    stream.event(9, 'PublisherDestroyed')
    await assert.rejects(pending, /closed/)
    assert.equal(stream.cancelled, 0)
    stream.fail(stream.last('Publish'))
    await assert.rejects(sent, /denied/)
    assert.ok(publisher.closed)
  })

  it('honors close cancellation during drain and rejects the outstanding operation', async () => {
    const { publisher, stream } = await child(await open())
    const pending = publisher.publish(1)
    const controller = new AbortController()
    const closing = publisher.close({ signal: controller.signal })
    controller.abort()
    await Promise.all([assert.rejects(closing, { name: 'AbortError' }), assert.rejects(pending, /closed/)])
    assert.ok(publisher.closed)
    assert.equal(stream.calls.at(-1).type, 'Publish')
  })

  it('rejects denied or unacknowledged destroys without confusing them with remote events', async () => {
    const parent = await open()
    const { publisher, stream } = await child(parent)
    const close = publisher.close()
    await tick()
    stream.end(stream.last('DestroyPublisher'))
    await assert.rejects(close, /Expected/)
    assert.ok(publisher.closed)
    const denied = parent.destroy()
    streams[0].fail(streams[0].last('DestroyTopic'))
    await assert.rejects(denied, /denied/)
    assert.ok(parent.active)
    const unknown = parent.destroy()
    streams[0].end(streams[0].last('DestroyTopic'))
    await assert.rejects(unknown, /Expected/)
    assert.ok(parent.released && !parent.destroyed)
  })

  it('does not let early or stale topic events acknowledge destroy or retire a replacement', async () => {
    const parent = await open()
    const { publisher } = await child(parent)
    let notifications = 0
    parent.on('destroyed', () => { notifications++ })
    const destroy = parent.destroy()
    const original = streams[0]
    const id = original.last('DestroyTopic')
    assert.equal(unpack(google + 'StringValue', original.calls.at(-1).message).value, 'orders')
    original.event(7, 'TopicDestroyed')
    assert.ok(!parent.destroyed)
    original.event(8, 'TopicDestroyed')
    assert.ok(parent.destroyed && publisher.closed)
    const replacement = await open()
    original.event(8, 'TopicDestroyed')
    original.fail(id)
    await assert.rejects(destroy, /denied/)
    assert.equal(notifications, 1)
    assert.equal(replacement, await session.getTopic('orders'))
    const next = replacement.destroy()
    streams.at(-1).empty('DestroyTopic')
    await next
    assert.ok(replacement.destroyed)
  })

  it('rejects a draining close on stream loss and does not dispatch waiting calls', async () => {
    const { publisher, stream } = await child(await open())
    const first = publisher.publish('first')
    const second = publisher.publish('second')
    const close = publisher.close()
    const rejected = Promise.all([assert.rejects(first, /lost/), assert.rejects(second, /closed/),
      assert.rejects(close, /retired/)])
    stream.emit('error', new Error('lost'))
    await rejected
    assert.equal(stream.calls.filter(c => c.type === 'Publish').length, 1)
  })

  it('discards publishes still waiting for the transport writer when a publisher is released', async () => {
    const { publisher, stream } = await child(await open())
    stream.writable = false
    const first = publisher.publish('first')
    const second = publisher.publish('second')
    stream.publish()
    await first
    stream.event(9, 'PublisherReleased')
    stream.emit('drain')
    await assert.rejects(second, /before dispatch/)
    assert.equal(stream.calls.filter(c => c.type === 'Publish').length, 1)
  })

  it('closes opening and draining generations on session shutdown', async () => {
    const parent = await open()
    const destroy = parent.destroy()
    streams[0].event(8, 'TopicDestroyed')
    const opening = session.getTopic('orders')
    const settled = Promise.all([assert.rejects(opening, /closed/), assert.rejects(destroy, /closed/)])
    await session.close()
    await settled
    await assert.rejects(session.getTopic('orders'), /closing/)
  })

  async function subscribe (parent, options) {
    const pending = parent.createSubscriber(options ?? { group: 'workers' })
    const stream = streams.at(-1)
    stream.topic()
    await tick()
    stream.answer('EnsureSimpleSubscriber', 0, pack(wire + 'EnsureSubscriberResponse', { proxyId: 11 }))
    return { sub: await pending, stream }
  }

  it('uses POF on every child, validating the full batch before dispatch and preserving partial acknowledgements', async () => {
    await session.close()
    session = new Session({ format: 'pof', scope: 'tenant' })
    const parent = await open()
    const { publisher, stream } = await child(parent)
    for (const value of [null, undefined, {}, 2147483648]) {
      await assert.rejects(publisher.publishBatch(['unsent', value]))
    }
    assert.equal(stream.calls.length, 2)
    const sent = publisher.publishBatch([1, 1n, false, ''])
    const { values } = unpack(wire + 'PublishRequest', stream.calls.at(-1).message)
    assert.deepEqual(values.map(v => v.toString('hex')), ['154101', '154201', '154a00', '154e00'])
    stream.publish(ack([accepted(), { error: { message: 'conversion failed' } }], { status: 'TopicFull' }))
    const result = await sent
    assert.equal(result.successful, false)
    assert.equal(result.acceptedCount, 2)
    assert.equal(result.confirmedCount, 1)
    assert.equal(result.statuses[1].message, 'conversion failed')
    assert.equal(stream.calls.length, 3)
  })

  it('retires only the failing POF subscriber without partial delivery, JSON fallback or commit', async () => {
    await session.close()
    session = new Session({ format: 'pof', scope: 'tenant' })
    const parent = await open()
    const long = encodedDelivery(Buffer.from('154201', 'hex'))
    for (const value of [codec.serialize('wrong format'), Buffer.from('1564', 'hex'), Buffer.from('15939c010040', 'hex')]) {
      const { sub, stream } = await subscribe(parent)
      const read = sub.receiveBatch(2)
      stream.receive([long, encodedDelivery(value)])
      await assert.rejects(read)
      assert.ok(sub.closed && parent.active)
      assert.equal(stream.calls.length, 3)
    }
    const { sub, stream } = await subscribe(parent)
    const read = sub.receive()
    stream.receive([long])
    const row = await read
    assert.equal(row.value, 1n)
    const commit = sub.commit(row)
    stream.commit()
    assert.ok((await commit).successful)
  })

  it('targets named group operations and keeps other subscribers when deleting a group', async () => {
    const parent = await open()
    const stream = streams[0]
    const created = parent.ensureSubscriberGroup('workers')
    assert.equal(stream.calls.at(-1).proxyId, 8)
    assert.equal(unpack(wire + 'EnsureSubscriberGroupRequest', stream.calls.at(-1).message).subscriberGroup, 'workers')
    stream.answer('EnsureSubscriberGroup', 8, pack(google + 'Empty', {}))
    await created
    const names = parent.getSubscriberGroups()
    assert.equal(unpack(google + 'StringValue', stream.calls.at(-1).message).value, 'orders')
    stream.answer('GetSubscriberGroups', 0, pack('coherence.common.v1.CollectionOfStringValues', { values: ['workers'] }))
    assert.deepEqual(await names, new Set(['workers']))
    const count = parent.getRemainingMessages('workers')
    assert.equal(stream.calls.at(-1).proxyId, 8)
    stream.answer('GetRemainingMessages', 8, pack(google + 'Int32Value', { value: 2 }))
    assert.equal(await count, 2)
    const { sub } = await subscribe(parent)
    const anonymous = await subscribe(parent, {})
    assert.equal(sub.group, 'workers')
    assert.equal(anonymous.sub.group, undefined)
    const deleting = parent.destroySubscriberGroup('workers')
    await assert.rejects(parent.createSubscriber({ group: 'workers' }), /deletion/)
    stream.answer('DestroySubscriberGroup', 8, pack(google + 'Empty', {}))
    await deleting
    assert.ok(sub.closed && !anonymous.sub.closed && parent.active)
    assert.equal((await readOne(anonymous)).value, 'one')
  })

  it('validates group names, poll options, counts and expired requests before dispatch', async () => {
    const parent = await open()
    for (const group of ['', '  ', 42, null]) {
      await assert.rejects(parent.createSubscriber({ group }), TypeError)
      await assert.rejects(parent.ensureSubscriberGroup(group), TypeError)
      await assert.rejects(parent.getRemainingMessages(group), TypeError)
      await assert.rejects(parent.destroySubscriberGroup(group), TypeError)
    }
    await assert.rejects(parent.createSubscriber({ completeOnEmpty: 'false' }), TypeError)
    await assert.rejects(parent.createSubscriber({ deadline: 0 }), /deadline/)
    assert.equal(streams.length, 1)
    const { sub, stream } = await subscribe(parent)
    for (const max of [0, -1, 1.5, 2 ** 31]) await assert.rejects(sub.receiveBatch(max), RangeError)
    await assert.rejects(sub.receive({ signal: AbortSignal.abort() }), { name: 'AbortError' })
    await assert.rejects(sub.receive({ deadline: 1 }), /deadline/)
    await assert.rejects(sub.close({ signal: AbortSignal.abort() }), { name: 'AbortError' })
    assert.ok(!sub.closed)
    assert.equal(stream.calls.length, 2)
  })

  it('retires a deactivated subscriber during ensure and waits for close errors despite terminal events', async () => {
    const parent = await open()
    const opening = parent.createSubscriber({ group: 'workers' })
    const stream = streams.at(-1)
    stream.topic()
    await tick()
    stream.subscriberEvent('SubscriberGroupDestroyed')
    await assert.rejects(opening, /retired/)
    const reader = await subscribe(parent)
    const closing = reader.sub.close()
    reader.stream.subscriberEvent('SubscriberReleased')
    reader.stream.fail(reader.stream.last('DestroySubscriber'))
    await assert.rejects(closing, /denied/)
    assert.ok(reader.sub.closed && parent.active)
    const other = await subscribe(parent)
    const deletion = parent.destroySubscriberGroup('workers')
    streams[0].fail(streams[0].last('DestroySubscriberGroup'))
    await assert.rejects(deletion, /denied/)
    assert.equal((await readOne(other)).value, 'one')
  })

  it('preserves complete batches, timestamps, falsy values and exact per-channel positions without committing', async () => {
    const parent = await open()
    const { sub, stream } = await subscribe(parent, { group: 'workers', completeOnEmpty: true })
    const ensure = unpack(wire + 'EnsureSimpleSubscriberRequest', stream.calls.at(-1).message)
    assert.ok(ensure.completeOnEmpty)
    assert.equal(ensure.subscriberGroup, 'workers')
    assert.equal(ensure.topic, 'orders')
    const pending = sub.receiveBatch(3)
    const request = stream.calls.at(-1)
    assert.equal(request.proxyId, 11)
    assert.equal(unpack(wire + 'SimpleReceiveRequest', request.message).maxMessages, 3)
    const values = [delivery(false), delivery(0, { channel: 1 }), delivery('', accepted(2))]
    stream.reply(request.id, 11, pack(wire + 'SimpleReceiveResponse', { values }))
    await tick()
    stream.end(request.id)
    const rows = await pending
    assert.deepEqual(rows.map(row => row.value), [false, 0, ''])
    assert.deepEqual(rows.map(row => row.channel), [4, 1, 4])
    assert.equal(rows[0].timestamp.getTime(), 1700000000123)
    assert.deepEqual(rows[2].position, { page: BigInt(id64), offset: 2 })
    assert.ok(Object.isFrozen(rows[2]) && Object.isFrozen(rows[2].position))
    assert.equal(stream.last('SimpleReceive'), request.id)
    const poll = sub.receive()
    stream.receive([])
    assert.equal(await poll, null)
    const empty = sub.receiveBatch(2)
    stream.receive([], 'ChannelExhausted')
    assert.deepEqual(await empty, [])
  })

  it('only commits original receipts on this subscriber and matches successful acknowledgements', async () => {
    const parent = await open()
    const reader = await subscribe(parent)
    const { sub, stream } = reader
    const row = await readOne(reader)
    const other = await subscribe(parent)
    await assert.rejects(other.sub.commit(row), /this subscriber/)
    await assert.rejects(sub.commit({ ...row }), /this subscriber/)
    await assert.rejects(sub.commit({ ...row, channel: 2 }), /this subscriber/)
    await assert.rejects(sub.commit(row, { signal: AbortSignal.abort() }), { name: 'AbortError' })
    assert.equal(stream.calls.length, 3)
    for (const status of ['Committed', 'AlreadyCommitted']) {
      const task = sub.commit(row)
      const request = stream.calls.at(-1)
      const pair = unpack(wire + 'ChannelAndPosition', request.message)
      assert.equal(pair.channel, 4)
      assert.deepEqual(unpack(wire + 'PagedPosition', pair.position.position), { page: id64, offset: 1 })
      stream.commit({ status, head: accepted(2).position })
      const result = await task
      assert.ok(result.successful)
      assert.equal(result.status, status)
      assert.deepEqual(result.position, row.position)
      assert.equal(result.head.offset, 2)
    }
    const close = sub.close()
    assert.equal(unpack(google + 'Int32Value', stream.calls.at(-1).message).value, 11)
    stream.subscriberEvent('SubscriberReleased')
    stream.empty('DestroySubscriber')
    await close
    assert.ok(sub.closed && parent.active && !other.sub.closed)
  })

  it('separates rejected and unowned commits from invalid, denied and ambiguous responses', async () => {
    const reader = await subscribe(await open())
    const { sub, stream } = reader
    const row = await readOne(reader)
    for (const status of ['Rejected', 'Unowned', 'NothingToCommit', 'Committed']) {
      const result = sub.commit(row)
      stream.commit({ status, error: { message: 'stale' } })
      const ack = await result
      assert.equal(ack.status, status)
      assert.equal(ack.error, 'stale')
      assert.equal(ack.successful, false)
    }
    for (const response of [{ channel: 2 }, { status: 'AlreadyCommitted', ...accepted(2) }, { status: 99 }, { position: null }]) {
      const invalid = sub.commit(row)
      stream.commit(response)
      await assert.rejects(invalid, /commit/)
    }
    const denied = sub.commit(row)
    const id = stream.last('CommitPosition')
    stream.reply(id, 11, pack(wire + 'CommitResponse', { channel: 4, ...accepted(1) }))
    stream.fail(id)
    await assert.rejects(denied, /denied/)
    const missing = sub.commit(row)
    stream.end(stream.last('CommitPosition'))
    await assert.rejects(missing, /Expected/)
    const lost = sub.commit(row)
    stream.emit('error', new Error('lost'))
    await assert.rejects(lost, /lost/)
    await assert.rejects(sub.commit(row), /closed/)
    assert.equal(streams.length, 2)
  })

  it('retires a cancelled commit ID and discards its late response without replay', async () => {
    const reader = await subscribe(await open())
    const { sub, stream } = reader
    const row = await readOne(reader)
    const controller = new AbortController()
    const commit = sub.commit(row, { signal: controller.signal })
    const id = stream.last('CommitPosition')
    controller.abort()
    await assert.rejects(commit, { name: 'AbortError' })
    const channels = sub.getOwnedChannels()
    stream.reply(id, 11, pack(wire + 'CommitResponse', { channel: 4, ...accepted(1) }))
    stream.end(id)
    stream.answer('GetOwnedChannels', 11, pack('coherence.common.v1.CollectionOfInt32', { values: [1, 2] }))
    assert.deepEqual(await channels, new Set([1, 2]))
    assert.equal(stream.calls.filter(c => c.type === 'CommitPosition').length, 1)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })

  it('wakes a blocking receive only after confirmed emptiness and leaves heartbeat independent', async () => {
    const reader = await subscribe(await open())
    const { sub, stream } = reader
    const pending = sub.receive()
    const id = stream.last('SimpleReceive')
    stream.reply(id, 11, pack(wire + 'SimpleReceiveResponse', { status: 'ChannelExhausted' }))
    stream.subscriberEvent('SubscriberChannelPopulated')
    await tick()
    assert.equal(stream.last('SimpleReceive'), id)
    stream.end(id)
    await tick()
    const heartbeat = sub.heartbeat()
    stream.answer('SubscriberHeartbeat', 11, pack(google + 'Empty', {}))
    await heartbeat
    stream.subscriberEvent('SubscriberChannelAllocation')
    await tick()
    assert.notEqual(stream.last('SimpleReceive'), id)
    stream.receive([delivery()])
    assert.equal((await pending).value, 'one')
  })

  it('serializes receives and cancels a waiting reader independently under its original deadline', async () => {
    const reader = await subscribe(await open())
    const { sub, stream } = reader
    const first = sub.receive()
    const controller = new AbortController()
    const second = sub.receive({ signal: controller.signal })
    const expiring = sub.receive({ deadline: Date.now() + 25 })
    const third = sub.receive()
    controller.abort()
    await assert.rejects(second, { name: 'AbortError' })
    await assert.rejects(expiring, /deadline/)
    assert.equal(stream.calls.length, 3)
    stream.receive([delivery()])
    assert.equal((await first).value, 'one')
    await tick()
    stream.receive([delivery('two')])
    assert.equal((await third).value, 'two')
    assert.equal(stream.calls.length, 4)
    assert.ok(!sub.closed)
  })

  it('retires on uncertain reads and isolates late data and events from a new group member', async () => {
    const parent = await open()
    const { sub, stream } = await subscribe(parent)
    const controller = new AbortController()
    const first = sub.receive({ signal: controller.signal })
    const id = stream.last('SimpleReceive')
    const second = sub.receive()
    controller.abort()
    await Promise.all([assert.rejects(first, { name: 'AbortError' }), assert.rejects(second, /closed/)])
    assert.ok(sub.closed && parent.active)
    const fresh = await subscribe(parent)
    stream.reply(id, 11, pack(wire + 'SimpleReceiveResponse', { values: [delivery()] }))
    stream.end(id)
    stream.subscriberEvent('SubscriberGroupDestroyed')
    fresh.stream.subscriberEvent('SubscriberGroupDestroyed', 12)
    fresh.stream.subscriberEvent('SubscriberChannelsLost')
    assert.equal((await readOne(fresh)).value, 'one')
    assert.ok(!fresh.sub.closed)
    assert.equal(stream.calls.length, 3)
  })

  it('bounds empty retries and interrupts a blocked reader on close, deletion or shutdown', async () => {
    const parent = await open()
    const first = await subscribe(parent)
    const expiring = first.sub.receive({ deadline: Date.now() + 60 })
    first.stream.receive([])
    await assert.rejects(expiring, /deadline/)
    assert.ok(first.sub.closed)
    const next = await subscribe(parent)
    const blocked = next.sub.receive()
    next.stream.receive([])
    await tick()
    await next.sub.close()
    await assert.rejects(blocked, /closed/)
    const last = await subscribe(parent)
    const active = last.sub.receive()
    last.stream.subscriberEvent('SubscriberGroupDestroyed')
    await assert.rejects(active, /retired/)
    const final = await subscribe(parent)
    const reads = Promise.all([assert.rejects(final.sub.receive(), /closed/), assert.rejects(final.sub.receive(), /closed/)])
    await session.close()
    await reads
    assert.ok(final.sub.closed)
  })

  it('fails uncertain or malformed receives as a whole and never automatically resubmits', async () => {
    const parent = await open()
    for (const row of [delivery(null), delivery('x', { timestamp: null }), delivery('x', { channel: -1 }),
      delivery('x', accepted(-1)), delivery('x', { position: {} }), delivery('x', { timestamp: { nanos: 1e9 } })]) {
      const { sub, stream } = await subscribe(parent)
      const pending = sub.receiveBatch(2)
      stream.receive([delivery(), row])
      await assert.rejects(pending)
      assert.ok(sub.closed)
      assert.equal(stream.calls.length, 3)
    }
    for (const status of ['UnknownSubscriber', 'ChannelNotAllocatedChannel', 'ChannelExhausted', 'ReceiveSuccess']) {
      const { sub, stream } = await subscribe(parent)
      const read = sub.receive()
      stream.receive([delivery(), delivery()], status)
      await assert.rejects(read, /failed|Too many/)
      assert.ok(sub.closed)
    }
    const { sub, stream } = await subscribe(parent)
    const rejected = sub.receive()
    stream.fail(stream.last('SimpleReceive'))
    await assert.rejects(rejected, /denied/)
    assert.ok(sub.closed)
  })
})
