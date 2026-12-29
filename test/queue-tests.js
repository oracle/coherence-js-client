/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter, getEventListeners } = require('node:events')
const { mock } = require('node:test')
const { beforeEach, afterEach, describe, it } = require('mocha')
const { PofFrame, Session, QueueType, util } = require('../lib')
const protocol = require('../lib/v1/protocol')
const { pack, unpack } = protocol
const wire = 'coherence.concurrent.queue.v1.'
const codec = util.SerializerRegistry.instance().serializer('json')

class Stream extends EventEmitter {
  requests = []
  cancelled = 0
  writable = true

  write ({ id, init, message }) {
    if (init) this.init = init
    else this.requests.push({ id, ...unpack(wire + 'NamedQueueRequest', message) })
    return this.writable
  }

  constructor (format) {
    super()
    this.format = format
  }

  cancel () { this.cancelled++ }

  start () {
    assert.equal(this.init.protocol, 'QueueService')
    assert.equal(this.init.format, this.format)
    this.emit('data', { id: '1', response: 'init', init: { protocolVersion: 1 } })
  }

  last (type) {
    const request = this.requests.at(-1)
    assert.equal(request?.type, type)
    return request.id
  }

  reply (id, queueId, message, type = 'Message') {
    this.emit('data', { id, response: 'message', message: pack(wire + 'NamedQueueResponse', { type, queueId, message }) })
  }

  event (id, type = 'Destroyed') { this.reply('0', id, undefined, type) }
  end (id) { this.emit('data', { id, response: 'complete' }) }
  fail (id) { this.emit('data', { id, response: 'error', error: { message: 'denied' } }) }

  answer (operation, target, message) {
    const id = this.last(operation)
    this.reply(id, target, message)
    this.end(id)
  }
}

describe('Named queues', () => {
  let session, streams, openStream

  beforeEach(() => {
    session = new Session({ scope: 'tenant' })
    streams = []
    openStream = mock.method(protocol, 'openStream', () => {
      const stream = new Stream(session.options.format)
      streams.push(stream)
      return stream
    })
  })

  afterEach(async () => {
    openStream.mock.restore()
    await session.close()
    for (const stream of streams) assert.equal(stream.cancelled, 1)
  })

  function acquire (name, id = 1, type = QueueType.FIFO) {
    const initial = streams.length
    const result = session.getQueue(name, type)
    const stream = streams.at(-1)
    if (streams.length > initial) stream.start()
    stream.answer('EnsureQueue', id)
    return result
  }

  it('checks names, type and cancellation before opening a stream', async () => {
    await assert.rejects(session.getQueue('  '), /name/)
    await assert.rejects(session.getQueue('jobs', 'Unknown'), /type/)
    await assert.rejects(session.getQueue('jobs', undefined, { signal: AbortSignal.abort() }), { name: 'AbortError' })
    await assert.rejects(session.getQueue('jobs', undefined, { deadline: new Date(0) }), /deadline/)
    assert.equal(streams.length, 0)
  })

  it('uses the session POF format at both ends and keeps decode failures local to the read', async () => {
    await session.close()
    session = new Session({ format: 'pof', scope: 'tenant' })
    const q = await acquire('jobs', 7, QueueType.Deque)
    const [s] = streams
    assert.equal(s.init.scope, 'tenant')
    const bytes = hex => Buffer.from(hex, 'hex')
    await assert.rejects(q.offerHead({}), /Unregistered POF/)
    await assert.rejects(q.offerTail(new PofFrame(bytes('154201'))), /Unregistered POF/)
    await assert.rejects(q.offerTail(null), /null/)
    assert.equal(s.requests.length, 1)

    for (const value of [codec.serialize(1), bytes('1564'), bytes('1542'), bytes('15939c010040')]) {
      const read = q.peekTail()
      s.answer('PeekTail', 7, pack('coherence.common.v1.OptionalValue', { present: true, value }))
      await assert.rejects(read)
    }
    const offer = q.offerHead(9007199254740993n)
    const payload = unpack('google.protobuf.BytesValue', s.requests.at(-1).message)
    assert.deepEqual(payload.value, bytes('15428180808080808020'))
    s.answer('OfferHead', 7, pack(wire + 'QueueOfferResult', { succeeded: true, index: '-1' }))
    assert.deepEqual(await offer, { succeeded: true, index: -1n })
    const poll = q.pollTail()
    s.answer('PollTail', 7, pack('coherence.common.v1.OptionalValue', { present: true, value: payload.value }))
    assert.equal(await poll, 9007199254740993n)
    assert.equal(streams.length, 1)
  })

  it('shares one deque ensure and keeps the reverse operations off FIFO and paged handles', async () => {
    const direct = session.getDeque('jobs')
    const byKind = session.getQueue('jobs', QueueType.Deque)
    const [s] = streams
    await assert.rejects(session.getQueue('jobs'), /Conflicting/)
    s.start()
    assert.equal(s.requests.length, 1)
    assert.deepEqual(unpack(wire + 'EnsureQueueRequest', s.requests[0].message), { queue: 'jobs', type: 'Deque' })
    s.answer('EnsureQueue', 1)
    const q = await direct
    assert.equal(await byKind, q)
    assert.equal(q.type, QueueType.Deque)
    await assert.rejects(session.getQueue('jobs', QueueType.Paged), /Conflicting/)
    const fifo = await acquire('fifo', 2)
    const paged = await acquire('paged', 3, QueueType.Paged)
    for (const handle of [fifo, paged]) {
      for (const op of ['offerHead', 'peekTail', 'pollTail']) assert.equal(handle[op], undefined)
      await assert.rejects(session.getDeque(handle.name), /Conflicting/)
    }
    await q.release()
    await assert.rejects(q.offerHead('late'), /no longer active/)
    await assert.rejects(session.getQueue('jobs'), /Conflicting/)
    assert.equal(s.requests.length, 3)
    assert.notEqual(await acquire('jobs', 1, QueueType.Deque), q)
  })

  it('retains exact signed head indices, falsy elements and declined offers', async () => {
    const q = await acquire('jobs', 7, QueueType.Deque)
    const [s] = streams
    for (const value of [null, undefined, Number.NaN, { toJSON: () => null }]) {
      await assert.rejects(q.offerHead(value), /null/)
    }
    assert.equal(s.requests.length, 1)
    for (const [value, index] of [[false, '-9007199254740993'], [0, '0'], ['', '-1']]) {
      const offer = q.offerHead(value)
      const request = s.requests.at(-1)
      assert.equal(request.queueId, 7)
      assert.equal(codec.deserialize(unpack('google.protobuf.BytesValue', request.message).value), value)
      s.answer('OfferHead', 7, pack(wire + 'QueueOfferResult', { succeeded: true, index }))
      assert.deepEqual(await offer, { succeeded: true, index: BigInt(index) })
      const row = pack('coherence.common.v1.OptionalValue', { present: true, value: codec.serialize(value) })
      const peek = q.peekTail()
      s.answer('PeekTail', 7, row)
      assert.equal(await peek, value)
      const poll = q.pollTail()
      s.answer('PollTail', 7, row)
      assert.equal(await poll, value)
    }
    for (const [index, reason] of [['-9223372036854775808', 'capacity'], ['0', 'rejected']]) {
      const offer = q.offerHead('declined')
      s.answer('OfferHead', 7, pack(wire + 'QueueOfferResult', { succeeded: false, index }))
      assert.deepEqual(await offer, { succeeded: false, reason })
    }
  })

  it('does not dispatch expired operations or confuse late cancelled tail data with another reader', async () => {
    const q = await acquire('jobs', 1, QueueType.Deque)
    const [s] = streams
    const cancelled = { signal: AbortSignal.abort() }
    await assert.rejects(q.offerHead('not sent', cancelled), { name: 'AbortError' })
    await assert.rejects(q.peekTail(cancelled), { name: 'AbortError' })
    await assert.rejects(q.pollTail({ deadline: Date.now() - 1 }), /deadline/)
    assert.equal(s.requests.length, 1)
    const controller = new AbortController()
    const poll = q.pollTail({ signal: controller.signal })
    const old = s.last('PollTail')
    controller.abort()
    await assert.rejects(poll, { name: 'AbortError' })
    const next = q.pollHead()
    s.reply(old, 1, pack('coherence.common.v1.OptionalValue', { present: true, value: codec.serialize('late') }))
    s.end(old)
    s.answer('PollHead', 1, pack('coherence.common.v1.OptionalValue', { present: false }))
    assert.equal(await next, null)
    assert.deepEqual(s.requests.map(r => r.type), ['EnsureQueue', 'PollTail', 'PollHead'])
  })

  it('isolates a replacement deque from an old stream with the same ID and a pending tail poll', async () => {
    const q = await acquire('jobs', 1, QueueType.Deque)
    const sibling = await acquire('keep', 2)
    const [s] = streams
    const poll = q.pollTail()
    const id = s.last('PollTail')
    let notifications = 0
    q.on('destroyed', handle => { if (handle === q && handle.destroyed) notifications++ })
    s.event(1)
    assert.equal(notifications, 1)
    const fresh = await acquire('jobs', 1, QueueType.Deque)
    assert.equal(streams.length, 2)
    assert.equal(await session.getQueue('keep'), sibling)
    s.event(1)
    await sibling.release()
    assert.equal(s.cancelled, 0)
    s.fail(id)
    await assert.rejects(poll, /denied/)
    assert.equal(s.cancelled, 1)
    assert.equal(await session.getDeque('jobs'), fresh)
    assert.ok(fresh.active)
    assert.equal(notifications, 1)
    assert.deepEqual(s.requests.map(r => r.type), ['EnsureQueue', 'EnsureQueue', 'PollTail'])
  })

  it('never replays ambiguous head offers or tail polls after stream loss', async () => {
    const q = await acquire('jobs', 1, QueueType.Deque)
    const [s] = streams
    const offer = q.offerHead('value')
    const poll = q.pollTail()
    s.emit('end')
    await Promise.all([assert.rejects(offer, /ended/), assert.rejects(poll, /ended/)])
    assert.ok(q.released && !q.destroyed)
    const fresh = await acquire('jobs', 1, QueueType.Deque)
    assert.notEqual(fresh, q)
    assert.deepEqual(s.requests.map(r => r.type), ['EnsureQueue', 'OfferHead', 'PollTail'])
    assert.deepEqual(streams[1].requests.map(r => r.type), ['EnsureQueue'])
  })

  it('shares one ensure with independent cancellation, deadlines and kind checks', async () => {
    const controller = new AbortController()
    const { signal } = controller
    const first = session.getQueue('jobs', QueueType.Paged, { signal })
    const second = session.getQueue('jobs', QueueType.Paged)
    const third = session.getQueue('jobs', QueueType.Paged, { deadline: Date.now() + 20 })
    await assert.rejects(session.getQueue('jobs'), /Conflicting/)
    controller.abort()
    await assert.rejects(first, { name: 'AbortError' })
    await assert.rejects(third, /deadline/)
    assert.equal(getEventListeners(signal, 'abort').length, 0)
    const [s] = streams
    s.start()
    assert.equal(s.init.scope, 'tenant')
    assert.equal(s.requests.length, 1)
    assert.deepEqual(unpack(wire + 'EnsureQueueRequest', s.requests[0].message), { queue: 'jobs', type: 'PagedQueue' })
    s.answer('EnsureQueue', 18)
    const q = await second
    assert.equal(q, await session.getQueue('jobs', QueueType.Paged))
    assert.equal(q.type, QueueType.Paged)
    await assert.rejects(session.getQueue('jobs'), /Conflicting/)
    assert.equal(s.requests.length, 1)
  })

  it('withdraws the last pending acquisition before Init and permits immediate retry', async () => {
    const controller = new AbortController()
    const opening = session.getQueue('jobs', undefined, { signal: controller.signal })
    const [s] = streams
    controller.abort()
    s.start()
    const replacement = acquire('jobs')
    await assert.rejects(opening, { name: 'AbortError' })
    assert.deepEqual(s.requests, [])
    assert.equal(streams.length, 2)
    assert.ok((await replacement).active)
  })

  it('uses a new stream on destroy after local release even without a pending ensure', async () => {
    const q = await acquire('jobs')
    const sibling = await acquire('keep', 2)
    const [s] = streams
    await q.release()
    s.event(1)
    const fresh = await acquire('jobs')
    assert.equal(streams.length, 2)
    assert.ok(fresh.active && sibling.active && q.released && !q.destroyed)
    assert.equal(s.cancelled, 0)
    await sibling.release()
    assert.equal(s.cancelled, 1)
  })

  it('separates names and proxy IDs across session scopes', async () => {
    const a = await acquire('jobs')
    session.options.scope = 'other'
    const b = await acquire('jobs', 1, QueueType.Paged)
    assert.equal(streams[1].init.scope, 'other')
    streams[0].event(1)
    assert.ok(a.destroyed && b.active)
    assert.equal(b, await session.getQueue('jobs', QueueType.Paged))
  })

  it('allows correct retry after a rejected ensure and rejects invalid or duplicate IDs', async () => {
    const sibling = await acquire('keep')
    const [s] = streams
    const denied = session.getQueue('jobs', QueueType.Paged)
    s.fail(s.last('EnsureQueue'))
    await assert.rejects(denied, /denied/)
    assert.ok((await acquire('jobs', 2)).active)
    await assert.rejects(acquire('duplicate', 1), /proxy ID/)
    await assert.rejects(acquire('zero', 0), /proxy ID/)
    assert.ok(sibling.active)
  })

  it('distinguishes rejected offers, capacity, exact indices and errors through Complete', async () => {
    const q = await acquire('jobs')
    const [s] = streams
    for (const value of [null, undefined, NaN, Infinity, { toJSON: () => null }]) {
      await assert.rejects(q.offerTail(value), /null/)
    }
    assert.equal(s.requests.length, 1)
    for (const [succeeded, index, result] of [
      [true, '0', { succeeded: true, index: 0n }],
      [true, '9007199254740993', { succeeded: true, index: 9007199254740993n }],
      [false, '-9223372036854775808', { succeeded: false, reason: 'capacity' }],
      [false, '0', { succeeded: false, reason: 'rejected' }]
    ]) {
      const offer = q.offerTail(false)
      const { value } = unpack('google.protobuf.BytesValue', s.requests.at(-1).message)
      assert.equal(codec.deserialize(value), false)
      s.answer('OfferTail', 1, pack(wire + 'QueueOfferResult', { succeeded, index }))
      assert.deepEqual(await offer, result)
    }
    const refused = q.offerTail('x')
    const id = s.last('OfferTail')
    s.reply(id, 1, pack(wire + 'QueueOfferResult', { succeeded: true }))
    s.fail(id)
    await assert.rejects(refused, /denied/)
    const missing = q.offerTail('y')
    s.end(s.last('OfferTail'))
    await assert.rejects(missing, /Expected v1 payload/)
  })

  it('preserves falsy payloads and distinguishes absence from malformed or null data', async () => {
    const q = await acquire('jobs')
    const [s] = streams
    for (const value of [0, false, '', { a: [false, null] }, undefined, null]) {
      const poll = q.pollHead()
      s.answer('PollHead', 1, pack('coherence.common.v1.OptionalValue', {
        present: value !== undefined, value: value === undefined ? undefined : codec.serialize(value)
      }))
      if (value === null) await assert.rejects(poll, /Invalid null/)
      else assert.deepEqual(await poll, value ?? null)
    }
    const peek = q.peekHead()
    s.answer('PeekHead', 1, pack('google.protobuf.Int32Value', { value: 1 }))
    await assert.rejects(peek, /OptionalValue/)
    const clear = q.clear()
    s.end(s.last('Clear'))
    await clear
    assert.ok(q.active)
  })

  it('keeps a pending operation alive after peer destroy and isolates reused IDs', async () => {
    const q = await acquire('jobs')
    const sibling = await acquire('sibling', 2)
    const [s] = streams
    const events = []
    q.on('truncated', h => events.push(['truncated', h.active]))
    q.on('destroyed', h => events.push(['destroyed', h.destroyed]))
    s.event(1, 'Truncated')
    const poll = q.pollHead()
    const id = s.last('PollHead')
    s.event(1)
    const replacement = await acquire('jobs')
    s.event(1)
    assert.deepEqual(events, [['truncated', true], ['destroyed', true]])
    assert.equal(streams.length, 2)
    assert.equal(sibling, await session.getQueue('sibling'))
    await sibling.release()
    assert.equal(s.cancelled, 0)
    s.fail(id)
    await assert.rejects(poll, /denied/)
    assert.equal(s.cancelled, 1)
    assert.equal(replacement, await session.getQueue('jobs'))
    assert.deepEqual(s.requests.map(r => r.type), ['EnsureQueue', 'EnsureQueue', 'PollHead'])
    await assert.rejects(q.clear(), /no longer active/)
  })

  it('retires an unbound destroyed ID even after local release and during a new ensure', async () => {
    const q = await acquire('jobs')
    const sibling = await acquire('sibling', 2)
    const [s] = streams
    let released = 0
    q.on('released', () => { released++ })
    await q.release()
    await q.release()
    assert.equal(released, 1)
    await assert.rejects(session.getQueue('jobs', QueueType.Paged), /Conflicting/)
    const opening = session.getQueue('jobs')
    const id = s.last('EnsureQueue')
    s.reply(id, 1)
    s.event(1)
    s.end(id)
    await assert.rejects(opening, /retired/)
    assert.ok((await acquire('jobs')).active)
    assert.equal(streams.length, 2)
    assert.ok(sibling.active && q.released && !q.destroyed)
  })

  it('waits for the matching Destroy terminal after an early event, including Error', async () => {
    for (const fail of [true, false]) {
      const q = await acquire('jobs')
      const s = streams.at(-1)
      const destroyed = q.destroy()
      const id = s.last('Destroy')
      assert.equal(q.active, false)
      await assert.rejects(session.getQueue('jobs'), /no longer active/)
      s.event(1)
      assert.equal(q.destroyed, true)
      assert.equal(s.cancelled, 0)
      if (fail) {
        s.fail(id)
        await assert.rejects(destroyed, /denied/)
      } else {
        s.end(id)
        await destroyed
      }
      assert.ok(q.destroyed && !q.active)
      assert.equal(s.cancelled, 1)
    }
  })

  it('handles Complete alone, denied and interrupted destroy without replay or stale reuse', async () => {
    const q = await acquire('jobs')
    const sibling = await acquire('sibling', 2)
    const [s] = streams
    const denied = q.destroy()
    s.fail(s.last('Destroy'))
    await assert.rejects(denied, /denied/)
    assert.ok(q.active)
    const controller = new AbortController()
    const interrupted = q.destroy({ signal: controller.signal })
    controller.abort()
    await assert.rejects(interrupted, { name: 'AbortError' })
    assert.ok(q.released && !q.destroyed)
    const fresh = await acquire('jobs')
    s.end(s.last('Destroy'))
    s.event(1)
    assert.ok(fresh.active && sibling.active)
    const done = fresh.destroy()
    streams[1].end(streams[1].last('Destroy'))
    await done
    assert.ok(fresh.destroyed)
  })

  it('drops withdrawn and retired writes before drain and ignores late data after cancellation', async () => {
    const q = await acquire('jobs')
    const sibling = await acquire('sibling', 2)
    const [s] = streams
    s.writable = false
    const controller = new AbortController()
    const offer = q.offerTail('once', { signal: controller.signal })
    const id = s.last('OfferTail')
    const poll = q.pollHead({ signal: controller.signal })
    const clear = q.clear()
    controller.abort()
    s.event(1)
    s.emit('drain')
    s.end(id)
    await Promise.all([assert.rejects(offer, { name: 'AbortError' }), assert.rejects(poll, { name: 'AbortError' }),
      assert.rejects(clear, /retired/)])
    assert.ok(sibling.active)
    assert.deepEqual(s.requests.map(r => r.type), ['EnsureQueue', 'EnsureQueue', 'OfferTail'])
  })

  it('detaches after an abandoned ensure and never replays a poll across stream loss', async () => {
    const sibling = await acquire('sibling', 2)
    const [s] = streams
    const controller = new AbortController()
    const opening = session.getQueue('jobs', undefined, { signal: controller.signal })
    controller.abort()
    await assert.rejects(opening, { name: 'AbortError' })
    const q = await acquire('jobs', 1, QueueType.Paged)
    s.answer('EnsureQueue', 1)
    assert.equal(streams.length, 2)
    assert.ok(q.active && sibling.active)
    const poll = q.pollHead()
    streams[1].emit('end')
    await assert.rejects(poll, /ended/)
    assert.ok(q.released && !q.active && sibling.active)
    const fresh = await acquire('jobs', 1, QueueType.Paged)
    assert.ok(fresh.active)
    assert.equal(streams.length, 3)
    assert.deepEqual(streams[2].requests.map(r => r.type), ['EnsureQueue'])
  })

  it('closes active and draining generations, fails pending calls and prevents reacquisition', async () => {
    const first = await acquire('jobs')
    const sibling = await acquire('sibling', 2)
    streams[0].event(1)
    const fresh = await acquire('jobs')
    const operations = [sibling.pollHead(), fresh.isEmpty(), session.getQueue('waiting')]
    await session.close()
    await Promise.all(operations.map(p => assert.rejects(p, /closed/)))
    assert.ok(first.destroyed && sibling.released && fresh.released)
    await assert.rejects(session.getQueue('jobs'), /closing/)
  })
})
