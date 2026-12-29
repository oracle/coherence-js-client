/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { EventEmitter, getEventListeners } = require('node:events')
const { describe, it, afterEach } = require('mocha')
const grpc = require('@grpc/grpc-js')
const { Session } = require('../lib')
const { bindings, pack, unpack } = require('../lib/v1/protocol')
const { Service, serviceFor, RequestError } = require('../lib/v1/transport')

const queue = 'coherence.concurrent.queue.v1.'
const queueReply = (queueId, type = 'Message') => pack(queue + 'NamedQueueResponse', { type, queueId })
const init = { id: '1', response: 'init', init: { protocolVersion: 1 } }
const end = id => ({ id, response: 'complete', complete: {} })
const reply = (id, target) => ({ id, response: 'message', message: queueReply(target) })
const error = id => ({ id, response: 'error', error: { message: 'wrong kind', error: Buffer.of(1) } })

class Stream extends EventEmitter {
  sent = []
  writable = true
  cancelled = 0

  write (message) {
    this.sent.push(message)
    return this.writable
  }

  cancel () { this.cancelled++ }

  receive (...rows) {
    for (const row of rows) this.emit('data', row)
  }
}

describe('v1 service transport', () => {
  let service, stream, session
  function setup (options = {}) {
    stream = new Stream()
    session = new Session({ scope: 'tenant', format: 'pof', ...options })
    service = new Service(session, 'QueueService', session.scope, session.options.format, () => stream)
    return service
  }

  afterEach(async () => {
    service?.close()
    await session?.close()
  })

  it('shares Init and matches interleaved results through Complete independently of events and heartbeat', async () => {
    setup()
    assert.equal(stream.sent.length, 0)
    const events = []
    const release = service.listen(8, e => events.push(e.type))
    const a = service.request('Size', 8)
    const b = service.request('Size', 9)
    assert.deepEqual(stream.sent, [{ id: '1', init: {
      protocol: 'QueueService', protocolVersion: 1, supportedProtocolVersion: 1, scope: 'tenant', format: 'pof'
    } }])
    stream.receive(init)
    const [, first, second] = stream.sent
    const event = id => ({ id: '0', response: 'message', message: queueReply(id, 'Destroyed') })
    stream.receive(reply(second.id, 9), reply(first.id, 8), event(7), event(8),
      { id: '0', response: 'heartbeat', heartbeat: {} }, end(second.id))
    assert.equal((await b).target, 9)
    assert.deepEqual(events, ['Destroyed'])
    release()
    const remove = service.listen(8, e => events.push(e.type))
    release()
    stream.receive(event(8), error(first.id))
    await assert.rejects(a, e => e instanceof RequestError && e.message === 'wrong kind' && e.detail[0] === 1)
    assert.deepEqual(events, ['Destroyed', 'Destroyed'])
    remove()
    assert.equal(service.closed, false)
  })

  it('preserves int64 request and result identities through protobuf encoding', async () => {
    setup()
    service.sequence = 9007199254740992n
    const tasks = [service.request('Size', 2), service.request('Size', 3)]
    stream.receive(init)
    const method = bindings()['coherence.proxy.v1.ProxyService'].subChannel
    for (const request of stream.sent.slice(1).reverse()) {
      const wire = method.requestDeserialize(method.requestSerialize(request))
      const target = unpack(queue + 'NamedQueueRequest', wire.message).queueId
      assert.equal(wire.id, target === 2 ? '9007199254740993' : '9007199254740994')
      for (const response of [reply(wire.id, target), end(wire.id)]) {
        stream.receive(method.responseDeserialize(method.responseSerialize(response)))
      }
    }
    assert.deepEqual((await Promise.all(tasks)).map(v => v.target), [2, 3])
    const name = 'coherence.topic.v1.PagedPosition'
    const value = { page: '9223372036854775807', offset: 42 }
    assert.deepEqual(unpack(name, pack(name, value)), value)
  })

  it('rejects invalid negotiation and stream errors without sending queued operations', async () => {
    for (const response of [error('1'), { ...init, id: '2' }, { ...init, init: { protocolVersion: 0 } }, end('1')]) {
      const instance = setup()
      const checks = [1, 2].map(i => assert.rejects(instance.request('PollHead', i), /Init|wrong kind/))
      stream.receive(response)
      await Promise.all(checks)
      assert.equal(stream.sent.length, 1)
      assert.equal(stream.cancelled, 1)
      await session.close()
    }
  })

  it('never writes withdrawn work, including when Init and drain are both pending', async () => {
    setup()
    stream.writable = false
    const stop = new AbortController()
    const cancelled = service.request('OfferTail', 2, undefined, { signal: stop.signal })
    const next = service.request('Size', 2)
    stream.receive(init)
    assert.equal(stream.sent.length, 1)
    stop.abort(new Error('stop'))
    await assert.rejects(cancelled, /stop/)
    stream.writable = true
    stream.emit('drain')
    assert.equal(stream.sent.length, 2)
    const sent = stream.sent[1]
    assert.equal(unpack(queue + 'NamedQueueRequest', sent.message).type, 'Size')
    stream.receive(reply(sent.id, 2), end(sent.id))
    assert.equal((await next).target, 2)
  })

  it('expires blocked requests and ignores late replies without cancelling a sibling', async () => {
    setup()
    const signal = new AbortController()
    const active = service.request('PollHead', 7, undefined, { signal: signal.signal })
    stream.writable = false
    stream.receive(init)
    const [, first] = stream.sent
    const expired = service.request('Clear', 7, undefined, { deadline: Date.now() + 30 })
    const next = service.request('Size', 7)
    signal.abort()
    await assert.rejects(active, e => e === signal.signal.reason)
    await assert.rejects(expired, { code: grpc.status.DEADLINE_EXCEEDED })
    stream.writable = true
    stream.emit('drain')
    assert.equal(stream.sent.length, 3)
    const id = stream.sent[2].id
    stream.receive(reply(first.id, 7), end(first.id), reply(id, 7), end(id))
    assert.equal((await next).target, 7)
    assert.equal(stream.cancelled, 0)
  })

  it('bounds readiness separately and removes request abort listeners', async () => {
    setup({ readyTimeoutInMillis: 30 })
    const { signal } = new AbortController()
    await assert.rejects(service.request('Clear', 42, undefined, { signal }), /Init deadline/)
    assert.equal(getEventListeners(signal, 'abort').length, 0)
    assert.equal(stream.cancelled, 1)
    stream.receive(init)
    assert.equal(stream.sent.length, 1)
  })

  it('keeps a shared stream usable when a call times out during Init', async () => {
    setup()
    const first = service.request('PollHead', 1, undefined, { deadline: Date.now() + 25 })
    const next = service.request('Size', 1)
    await assert.rejects(first, { code: grpc.status.DEADLINE_EXCEEDED })
    stream.receive(init)
    assert.equal(stream.sent.length, 2)
    const { id, message } = stream.sent[1]
    assert.equal(unpack(queue + 'NamedQueueRequest', message).type, 'Size')
    stream.receive(reply(id, 1), end(id))
    assert.equal((await next).target, 1)
  })

  it('discards stale events and replies after a generation closes', async () => {
    setup()
    const events = []
    service.listen(1, event => events.push(event))
    const pending = service.request('PollHead', 1)
    stream.receive(init, reply('2', 1))
    service.close()
    stream.receive(end('2'), { id: '0', response: 'message', message: queueReply(1, 'Destroyed') })
    await assert.rejects(pending, /closed/)
    assert.deepEqual(events, [])
    assert.equal(stream.cancelled, 1)
  })

  it('rejects pre-cancelled, expired, oversized and invalid requests before opening a stream', async () => {
    setup()
    await assert.rejects(service.request('Size', 1, undefined, { deadline: new Date(0) }), /deadline/)
    await assert.rejects(service.request('Size', 1, undefined, { signal: AbortSignal.abort() }), { name: 'AbortError' })
    await assert.rejects(service.request('OfferTail', 1, pack('google.protobuf.BytesValue',
      { value: Buffer.alloc(16 * 1024 * 1024) })), /buffer limit/)
    await assert.rejects(service.request('BadOperation'), /Unknown/)
    assert.equal(stream.sent.length, 0)
  })

  it('bounds queued work, releases all waiters on EOF and never replays a dispatched request', async () => {
    setup()
    const waiting = Array.from({ length: 256 }, () => assert.rejects(service.request('PollHead', 1), /ended/))
    await assert.rejects(service.request('Size', 1), /Too many/)
    stream.writable = false
    stream.receive(init)
    stream.emit('end')
    stream.emit('drain')
    stream.emit('error', new Error('late cancellation'))
    await Promise.all(waiting)
    await assert.rejects(service.request('Size', 1), /ended/)
    assert.equal(stream.sent.length, 2)
    assert.equal(stream.cancelled, 1)
  })

  it('validates envelopes, proxy IDs and unary cardinality without losing other replies', async () => {
    setup()
    const failed = [/payload/, /proxy ID/, /Multiple/].map(re => assert.rejects(service.request('Size', 3), re))
    const rows = []
    const partial = service.request('Size', 3, undefined, {}, r => rows.push(r.target))
    const noResult = service.request('Destroy', 3)
    stream.receive(init, { ...reply('2', 3), message: pack('google.protobuf.Empty', {}) },
      reply('3', 4), reply('4', 3), reply('4', 3), reply('5', 3), reply('5', 3), error('5'), end('6'))
    await Promise.all(failed)
    await assert.rejects(partial, /wrong kind/)
    assert.deepEqual(rows, [3, 3])
    assert.equal(await noResult, undefined)
  })
})

describe('v1 session and grpc-js integration', () => {
  let server, session

  async function start (subChannel) {
    server = new grpc.Server()
    if (subChannel) server.addService(bindings()['coherence.proxy.v1.ProxyService'], { subChannel })
    const port = await new Promise((resolve, reject) => server.bindAsync(
      '127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => e ? reject(e) : resolve(p)))
    session = new Session({
      address: '127.0.0.1:' + port, scope: 'tenant', format: 'pof', tls: { enabled: false },
      requestTimeoutInMillis: 1500
    })
  }

  afterEach(async () => {
    await session?.close()
    server?.forceShutdown()
  })

  for (const rejectFormat of [false, true]) {
    it('preserves UNIMPLEMENTED for ' + (rejectFormat ? 'rejected serializer' : 'missing service'), async () => {
      let calls = 0
      await start(rejectFormat ? call => {
        call.once('data', request => {
          calls++
          assert.equal(request.init.format, 'pof')
          assert.equal(request.init.scope, 'tenant')
          call.emit('error', { code: grpc.status.UNIMPLEMENTED, details: 'serializer explicitly rejected' })
        })
      } : undefined)
      const service = serviceFor(session, 'QueueService')
      await assert.rejects(service.request('Size', 1), e => e.code === grpc.status.UNIMPLEMENTED &&
        (rejectFormat ? /serializer explicitly rejected/ : /ProxyService/).test(e.details))
      assert.equal(calls, rejectFormat ? 1 : 0)
      assert.equal(service.closed, true)
      assert.equal(session.closed, false)
    })
  }

  it('uses the shared channel, retires only the failed service and never replays a lost poll', async () => {
    let channels = 0
    const operations = []
    await start(call => {
      channels++
      call.on('data', request => {
        const { id } = request
        if (request.init) {
          call.write({ id, init: { protocolVersion: 1 } })
          return
        }
        const { type } = unpack(queue + 'NamedQueueRequest', request.message)
        operations.push(type)
        if (type === 'PollHead') {
          call.emit('error', { code: grpc.status.UNAVAILABLE, details: 'reply lost' })
        } else {
          call.write(reply(id, 7))
          call.write(end(id))
        }
      })
    })
    const first = serviceFor(session, 'QueueService')
    assert.equal(serviceFor(session, 'QueueService'), first)
    assert.equal(channels, 0)
    assert.equal(session.channel.getConnectivityState(false), grpc.connectivityState.IDLE)
    await assert.rejects(first.request('PollHead', 7), { code: grpc.status.UNAVAILABLE })
    await assert.rejects(first.request('Size', 7), { code: grpc.status.UNAVAILABLE })
    const replacement = serviceFor(session, 'QueueService')
    assert.notEqual(first, replacement)
    assert.equal((await replacement.request('Size', 7)).target, 7)
    assert.equal(session.channel.getConnectivityState(false), grpc.connectivityState.READY)
    assert.deepEqual(operations, ['PollHead', 'Size'])
    assert.equal(channels, 2)
  })

  it('closes pending calls and Init before session shutdown and blocks late acquisition', async () => {
    const started = Promise.withResolvers()
    const open = new Set()
    await start(call => {
      call.on('data', request => {
        if (request.init) {
          if (request.init.protocol === 'QueueService') {
            call.write({ id: request.id, init: { protocolVersion: 1 } })
          } else open.add('Init')
        } else open.add('request')
        if (open.size === 2) started.resolve()
      })
    })
    const pending = [
      assert.rejects(serviceFor(session, 'QueueService').request('PollHead', 42), /closed/),
      assert.rejects(serviceFor(session, 'CacheService').request('Get', 42), /closed/)
    ]
    await started.promise
    await session.close()
    await Promise.all(pending)
    await session.waitUntilClosed()
    assert.throws(() => serviceFor(session, 'CacheService'), /closing/)
    assert.equal(session.channel.getConnectivityState(false), grpc.connectivityState.SHUTDOWN)
  })
})
