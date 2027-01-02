/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { describe, it } = require('mocha')
const grpc = require('@grpc/grpc-js')
const { UncertainMutationError } = require('../lib')
const { Service, RequestError } = require('../lib/v1/transport')
const { legacyMutation, mutationFailure } = require('../lib/mutation')
const { pack } = require('../lib/v1/protocol')

const initialized = { id: '1', response: 'init', init: { protocolVersion: 1 } }
const payload = pack('coherence.cache.v1.PutRequest', { key: Buffer.of(1), value: Buffer.of(2) })
function setup () {
  const stream = Object.assign(new EventEmitter(), {
    sent: [], writable: true, write (message) { this.sent.push(message); return this.writable }, cancel () {}
  })
  const session = { scope: '', options: { readyTimeoutInMillis: 1000 }, callOptions: () => ({}) }
  return { stream, service: new Service(session, 'CacheService', '', 'pof', () => stream) }
}
const uncertain = cause => error => error instanceof UncertainMutationError && error.cause === cause

describe('Cache mutation dispatch and lost confirmations', () => {
  for (const phase of ['before init', 'backpressure', 'dispatched']) {
    it('classifies cancellation ' + phase + ' and never replays retired work', async () => {
      const { service, stream } = setup()
      const control = new AbortController(), cause = new Error('caller cancellation')
      const pending = service.request('Put', 17, payload, { signal: control.signal })
      if (phase !== 'before init') {
        if (phase === 'backpressure') stream.writable = false
        // The Init write itself owns the backpressure claim.
        if (phase === 'backpressure') service.blocked = true
        stream.emit('data', initialized)
      }
      const failure = assert.rejects(pending, phase === 'dispatched' ? uncertain(cause) : e => e === cause)
      control.abort(cause)
      await failure
      stream.emit('drain')
      if (phase === 'before init') stream.emit('data', initialized)
      assert.equal(stream.sent.length, phase === 'dispatched' ? 2 : 1)
      service.close()
    })
  }

  for (const mode of ['close', 'throw', 'deadline', 'malformed', 'remote rejection']) {
    it('retains the failure cause for ' + mode, async () => {
      const { service, stream } = setup()
      const cause = new Error('writer failed')
      const deadline = mode === 'deadline' ? Date.now() + 25 : Infinity
      const pending = service.request('Put', 17, payload, { deadline })
      const failed = assert.rejects(pending, error => {
        if (mode === 'remote rejection') return error instanceof RequestError && !(error instanceof UncertainMutationError)
        assert.ok(error instanceof UncertainMutationError)
        if (['close', 'throw'].includes(mode)) assert.equal(error.cause, cause)
        if (mode === 'deadline') assert.equal(error.code, grpc.status.DEADLINE_EXCEEDED)
        return true
      })
      if (mode === 'throw') stream.write = () => { throw cause }
      stream.emit('data', initialized)
      const id = stream.sent[1]?.id
      if (mode === 'close') service.close(cause)
      if (mode === 'remote rejection') stream.emit('data', { id, response: 'error', error: { message: 'denied' } })
      if (mode === 'malformed') stream.emit('data', { id, response: 'message', message: { type_url: 'bad', value: Buffer.of(1) } })
      await failed
      service.close()
    })
  }

  it('keeps a sibling request and nonmutating failure independent', async () => {
    const { service, stream } = setup()
    const control = new AbortController(), cause = new Error('lost put')
    const write = service.request('Put', 17, payload, { signal: control.signal })
    const read = service.request('Size', 17)
    stream.emit('data', initialized)
    const failed = assert.rejects(write, uncertain(cause))
    control.abort(cause)
    await failed
    stream.emit('data', { id: stream.sent[2].id, response: 'complete' })
    assert.equal(await read, undefined)
    const next = service.request('Size', 17)
    const ended = assert.rejects(next, e => e === cause)
    service.close(cause)
    await ended
  })

  it('does not classify a known expired v0 call as handed to the transport', () => {
    const original = Object.assign(new Error('deadline'), { code: grpc.status.DEADLINE_EXCEEDED })
    let result
    const call = legacyMutation({ methodDefinition: { path: '/coherence.NamedCacheService/put',
      requestSerialize: () => Buffer.of(1) }, callOptions: { deadline: Date.now() - 1 },
    call: new EventEmitter(), callback: e => { result = e } })
    call.methodDefinition.requestSerialize({})
    call.callback(original)
    assert.equal(result, original)
  })

  it('withdraws a whole session before callbacks without touching a sibling session', () => {
    const { onConnectionLoss, afterWithdrawal } = require('../lib/connection-lifecycle')
    const a = new EventEmitter(), b = new EventEmitter()
    const resident = [true, true, true], observed = []
    // Public callback registered before the first owner.
    a.on('session_disconnected', () => observed.push([...resident]))
    const detach = [a, a, b].map((session, index) => onConnectionLoss(session, () => {
      resident[index] = false
      afterWithdrawal(session, () => observed.push([...resident]))
    }))
    a.emit('session_disconnected')
    assert.deepEqual(observed, [[false, false, true], [false, false, true], [false, false, true]])
    detach.forEach(close => close())
    assert.equal(b.listenerCount('session_disconnected'), 0)
    assert.equal(a.listenerCount('session_disconnected'), 1)
  })

  it('retains the original native socket failure on the connection', () => {
    const { Peer } = require('../lib/internal/extend/peer')
    const socket = Object.assign(new EventEmitter(), { remoteAddress: '127.0.0.1', remotePort: 1234, destroy () {} })
    const peer = new Peer(socket)
    const original = Object.assign(new Error('socket interruption'), { code: 'ECONNRESET' })
    socket.emit('error', original)
    assert.equal(peer.stopped.reason, original)
  })

  for (const method of ['put', 'putAll', 'invoke', 'invokeAll', 'truncate', 'destroy', 'addIndex', 'size']) {
    it('observes v0 serialization without replacing caller interceptors: ' + method, () => {
      const failure = Object.assign(new Error('lost reply'), { code: grpc.status.UNAVAILABLE })
      const interceptor = () => {}, options = { interceptors: [interceptor], deadline: Infinity }
      let result
      const stream = new EventEmitter()
      const call = legacyMutation({ methodDefinition: { path: '/coherence.NamedCacheService/' + method,
        requestSerialize: value => { if (value === 'invalid') throw new Error('local encoding'); return Buffer.of(1) } },
      callOptions: options, call: stream, callback: method === 'invokeAll' ? undefined : e => { result = e } })
      assert.equal(call.callOptions, options)
      const finish = () => {
        if (call.callback) call.callback(failure)
        else { stream.emit('error', failure); result = mutationFailure(failure) }
      }
      finish()
      assert.equal(result, failure)
      assert.throws(() => call.methodDefinition.requestSerialize('invalid'), /local encoding/)
      finish()
      assert.equal(result, failure)
      call.methodDefinition.requestSerialize('valid')
      finish()
      if (method === 'size') assert.equal(result, failure)
      else { assert.ok(uncertain(failure)(result)); assert.equal(result.code, grpc.status.UNAVAILABLE) }
    })
  }
})
