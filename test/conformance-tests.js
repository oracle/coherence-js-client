/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { describe, it } = require('mocha')

const { ViewInvalidation } = require('../lib/view-generation')
const { classify, observe } = require('./conformance/json-lists')
const { UncertainMutationError } = require('../lib')
const { Evidence, Subscription } = require('./conformance/subscription')
const { balance, decode, encode, entries } = require('./conformance/values')

const hello = { id: 'a', op: 'hello', args: { contractVersion: 1, protocol: 'v0' } }
const close = { id: 'b', op: 'close', args: {} }

function invoke (commands, format = 'json', role = 'reader') {
  const args = [require.resolve('./conformance/peer'), '127.0.0.1', '1', 'pof-s4-tests', format, role]
  const result = spawnSync(process.execPath, args, {
    input: commands.map(command => typeof command === 'string' ? command : JSON.stringify(command)).join('\n') + '\n',
    encoding: 'utf8', timeout: 5000
  })
  assert.ifError(result.error)
  const replies = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  return { status: result.status, replies }
}

describe('Standalone JS conformance peer', function () {
  this.timeout(10000)

  it('prints only correlated replies and closes independently of an unavailable member', () => {
    const { status, replies } = invoke([hello, close])
    assert.equal(status, 0)
    assert.deepEqual(replies.map(r => r.id), ['a', 'b'])
    assert.ok(replies.every(r => r.ok && Number.isInteger(r.ms) && r.ms >= 0))
    const peer = replies[0].result
    assert.equal(peer.protocol, 'v0')
    assert.equal(peer.client.version, require('../package.json').version)
    assert.deepEqual(peer.capabilities.protocols, ['v0'])
    assert.equal(peer.capabilities.accountV1Edit, false)
    assert.equal(peer.capabilities.ackUidAvailable, false)
    assert.equal(peer.capabilities.rawWireEvidence, false)
    assert.equal(peer.fixture.revision, '1.1.0')
  })

  it('rejects malformed framing or missing IDs before dispatching any later command', () => {
    for (const command of ['{', '', { op: 'hello' }]) {
      const { status, replies } = invoke([command, hello])
      assert.notEqual(status, 0)
      assert.deepEqual(replies, [])
    }
  })

  it('keeps the peer usable after protocol, operation and validation errors', () => {
    const { status, replies } = invoke([
      { ...hello, id: 'v1', args: { ...hello.args, protocol: 'v1' } }, hello,
      { id: '1', op: 'unknown', args: {} },
      { id: '2', op: 'get', args: { key: 'a' }, deadlineMs: 0 },
      { id: '3', op: 'put', args: { key: 'a', value: { root: 'Long', value: 42 } } }, close
    ], 'pof')
    assert.equal(status, 0)
    assert.deepEqual(replies.map(r => r.ok || r.error.code),
      ['UNSUPPORTED', true, 'UNSUPPORTED', 'INVALID_REQUEST', 'INVALID_REQUEST', true])
    assert.equal(replies[1].result.capabilities.accountV1Edit, true)
    assert.equal(replies[4].error.phase, 'put')
  })

  it('terminates an outstanding request at its deadline', () => {
    const { status, replies } = invoke([hello, { id: 't', op: 'get', args: { key: 'a' }, deadlineMs: 50 }, close])
    assert.notEqual(status, 0)
    assert.equal(replies.length, 2)
    assert.equal(replies[1].id, 't')
    assert.equal(replies[1].error.code, 'TIMEOUT')
  })

  it('preserves root widths, signed bounds and UTF-8 key ordering', () => {
    for (const invalid of [42, '9223372036854775808', '-9223372036854775809', '1.5']) {
      assert.throws(() => balance(invalid), /int64/)
    }
    for (const value of [null, { root: 'Integer', value: 1 }, { root: 'Boolean', value: false },
      { root: 'Long', value: '1' }, { root: 'Long', value: '-9223372036854775808' },
      { root: 'String', value: '🥁' }]) {
      assert.deepEqual(encode('pof', decode('pof', value)), value)
    }
    const rows = new Map([['🥁', true], ['\ue000', false], ['a', null]])
    assert.deepEqual(entries('json', rows).map(r => r.key), ['a', '\ue000', '🥁'])
  })

  it('retains old evidence across recovery and rejects expired generations and cursors', async () => {
    const filter = { id: 20, mask: 20, lite: true, predicate: { kind: 'always' } }
    const sub = new Subscription({}, 'json', { subscriptionId: 's', filters: [filter] })
    const first = sub.current
    for (let i = 0; i < 1025; i++) first.capture('json', filter, 'delete', { key: 'k' })
    sub.nextGeneration()
    await assert.rejects(first.read({ afterSequence: 0 }), { code: 'CURSOR_EXPIRED' })
    const { events } = await sub.events({ generation: 1, afterSequence: 1024 })
    assert.deepEqual(events, [{ subscriptionId: 's', generation: 1, sequence: 1025,
      filterId: 20, mask: 20, lite: true, type: 'delete', key: 'k' }])
    for (let i = 0; i < 7; i++) sub.nextGeneration()
    assert.throws(() => sub.events({ generation: 1, afterSequence: 1024 }), { code: 'CURSOR_EXPIRED' })
  })

  it('reports an interrupted snapshot if recovery retires the iterator after its first row', async () => {
    const filters = [{ id: 41, mask: 41, lite: false, predicate: { kind: 'always' } }]
    const sub = new Subscription({}, 'json', { subscriptionId: 's', filters })
    sub.view = {
      ready: true,
      * [Symbol.iterator] () {
        yield ['k', 12]
        throw new ViewInvalidation('listener-reset')
      }
    }
    await assert.rejects(sub.snapshot(), { code: 'INTERRUPTED' })
  })

  it('captures pre-ACK events including present nulls and absence', async () => {
    const log = new Evidence('s', 1)
    const pending = log.read({ afterSequence: 0, waitMs: 1000 })
    log.capture('pof', { id: 41, mask: 41, lite: false }, 'insert', { key: 'k', newValue: null })
    const { events, nextSequence } = await pending
    assert.equal(nextSequence, 1)
    assert.deepEqual(events[0].old, { present: false })
    assert.deepEqual(events[0].new, { present: true, value: null })
  })
})

describe('JSON list regression classification', () => {
  const image = 'phx.ocir.io/odx-stateservice/coherence-ce@sha256:a8df1e7979d7c79893b985c24fcf513c1a28631532cb9f2f9a50008b80fc6325'
  const marker = [['update', 31, 32]]
  const error = '2 UNKNOWN: internal gRPC request failed'
  const broken = { get: error, single: {}, mixed: { b: 7 }, previous: error, removed: error,
    full: marker, key: marker, shared: marker, near: 32 }

  it('checks only the exact original status through an uncertainty wrapper', async () => {
    const known = Object.assign(new Error(error), { code: 2 })
    for (const failure of [known, new UncertainMutationError(known, 'gRPC')]) {
      assert.equal(await observe(Promise.reject(failure)), error)
    }
    for (const original of [new Error(error), Object.assign(new Error('different failure'), { code: 2 }),
      Object.assign(new Error(error), { code: 14 })]) {
      const failure = new UncertainMutationError(original, 'gRPC')
      await assert.rejects(observe(Promise.reject(failure)), e => e === failure)
    }
    const unrelated = new Error('other wrapper', { cause: known })
    await assert.rejects(observe(Promise.reject(unrelated)), e => e === unrelated)
  })

  it('requires an exact legacy image and complete POF failure signature for #233', () => {
    assert.equal(classify('pof', image, broken), 'known-issue-233')
    assert.throws(() => classify('java', image, broken))
    assert.throws(() => classify('pof', undefined, broken))
    assert.throws(() => classify('pof', image.replace(/.$/, '0'), broken))
    for (const difference of [{ mixed: {} }, { previous: null }, { full: [] }, { near: 7 }]) {
      assert.throws(() => classify('pof', image, { ...broken, ...difference }))
    }
  })

  it('matches the serialization error reported on 14 and 15 only to those images', () => {
    const legacy = 'phx.ocir.io/odx-stateservice/coherence-ce@sha256:a136146c4f6fdda24c6c9ee1991bce85db15560f1b2e8540e7843a968aa61cf4'
    const message = '2 UNKNOWN: Caught an exception while serializing or deserializing: ' +
      'Failed to serialize object of type class java.lang.Object'
    const observed = { ...broken, get: message, previous: message, removed: message }
    assert.equal(classify('pof', legacy, observed), 'known-issue-233')
    assert.throws(() => classify('pof', image, observed))
    assert.throws(() => classify('pof', legacy, broken))
  })

  it('requires complete successful reads, previous values and delivery on new images', () => {
    const a = [1, 2]
    const b = [3, 2]
    const changes = [['insert', null, a], ['update', a, b], ['update', b, 31], ...marker]
    const complete = { get: a, single: { a }, mixed: { a, b: 7 }, previous: a, removed: b,
      full: changes, key: changes, shared: changes, near: a }
    for (const service of ['pof', 'java']) {
      assert.equal(classify(service, undefined, complete), 'passed')
      assert.equal(classify(service, image, complete), 'passed')
      for (const field of Object.keys(complete)) {
        assert.throws(() => classify(service, image, { ...complete, [field]: broken[field] }))
      }
    }
  })
})
