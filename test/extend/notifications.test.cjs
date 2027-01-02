/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { setImmediate: tick } = require('node:timers/promises')
const { event, Filters } = require('../../lib')
const { PofContext } = require('../../lib/pof-context')
const { PofSerializer } = require('../../lib/pof')
const { Keys } = require('../../lib/internal/extend/keys')
const { createCache } = require('../../lib/internal/extend/cache')
const { frame, FrameReader, binary, lifecycle, yes } = require('../../lib/internal/extend/protocol')

const codec = new PofContext()
const wire = new PofSerializer()
const raw = input => new FrameReader().push(input)
const int = value => ({ type: 'Integer', value })
const ids = (...value) => ({ type: 'long[]', value })
const payload = value => binary(codec.serialize(value))
const absent = { type: 'null' }
const key = new Keys(codec).freeze('k')
const body = (fields, version = 10) => raw(frame(7, 13, version, fields))
const fields = [[0, int(2)], [1, ids(0n, 3n)], [2, binary(key.routed)], [3, payload(5)], [4, payload(4)]]

test('NamedCache 10 uses new before old, skips empty filter slots and retains long IDs', () => {
  const notice = lifecycle(body([...fields, [5, yes], [6, int(1)], [9, yes]]))
  assert.equal(notice.id, 7)
  assert.equal(notice.kind, 'entry')
  assert.deepEqual(notice.change, {
    filters: [3n], key: key.frame, newValue: codec.serialize(5), oldValue: codec.serialize(4),
    id: 2, synthetic: true, priming: false, expired: true, transformed: false
  })
  const prime = lifecycle(body([[0, int(74)], [1, ids(9007199254740993n, 0n)], [2, binary(key.frame)],
    [3, payload(null)], [4, absent], [5, yes], [8, yes]])).change
  assert.equal(prime.id, 2)
  assert.equal(prime.priming, true)
  assert.deepEqual(prime.filters, [9007199254740993n])
  assert.deepEqual(prime.newValue, codec.serialize(null))
  assert.equal(prime.oldValue, undefined)
  assert.deepEqual(lifecycle(raw(frame(7, 56, 10, []))), { kind: 'no-storage', id: 7 })
})

for (const [label, index, field] of [
  ['unknown entry id', 0, int(5)], ['unconfirmed prime', 0, int(74)],
  ['negative filter', 1, ids(-1n)], ['wrong filter width', 1, int(3)],
  ['missing key', 2, absent], ['invalid key frame', 2, binary(Buffer.from([21, 65]))],
  ['truncated value', 3, binary(Buffer.from([21]))], ['unknown state', 6, int(3)],
  ['entry with truncate marker', 7, yes], ['wrong expiry type', 9, int(1)], ['extra field', 10, yes]
]) {
  test('reject ' + label, () => {
    const changed = new Map(fields)
    changed.set(index, field)
    const bytes = body([...changed])
    assert.throws(() => lifecycle(bytes))
  })
}

test('never infer reply priming support from a v6 request', () => {
  assert.throws(() => lifecycle(body(fields, 6)))
})

// Real native commands and ACKs, with no TCP scheduling or application events
// from writes. Gate only the replies needed to exercise a particular ordering.
function fixture (answer) {
  const calls = []
  const channel = {
    keys: new Keys(codec), timeout: 3000, check () {},
    guard () { return () => {} },
    invalidateReads () {},
    async execute (action, signal = new AbortController().signal) {
      return action(async build => {
        const id = BigInt(calls.length + 1)
        const req = build(7, id)
        const msg = wire.deserializeRaw(raw(req.bytes).subarray(1))
        calls.push(msg)
        const result = await answer(msg, id)
        const partial = msg.typeId === 41
        return req.read(raw(frame(7, partial ? 1000 : 0, 10, [[0, { type: 'Long', value: id }],
          ...(partial ? (new Map(msg.fields).get(2)?.value === true
            ? [[2, { type: 'Compact', value: 1 }], [4, { type: 'List', value: result.value.map(([key]) => key) }], [7, absent], [8, absent]]
            : [[2, { type: 'Compact', value: 2 }], [5, result], [7, absent], [8, absent]]) : [[3, result]])])))
      }, signal)
    }
  }
  const handle = createCache('test', channel, codec, () => {})
  return { cache: handle.cache, channel, calls }
}

test('route one original by owner and isolate projected and unknown filter IDs', async () => {
  const { cache, channel, calls } = fixture(() => absent)
  const first = new event.MapListener()
  const second = new event.MapListener()
  const seen = []
  first.on('update', e => {
    // The next owner must see its own copy.
    e.keyBytes.fill(0)
    seen.push('first')
  })
  second.on('update', e => seen.push(e.key))
  await cache.addMapListener(first, 'k')
  await cache.addMapListener(first, Filters.always())
  await cache.addMapListener(second, Filters.always())
  await cache.addMapListener(second, Filters.always())
  assert.equal(calls.length, 2)
  const entry = lifecycle(body(fields)).change
  channel.entry({ ...entry, filters: [0n, 1n, 1n, 99n] })
  channel.entry({ ...entry, filters: [1n], transformed: true })
  await tick()
  assert.deepEqual(seen, ['first', 'k'])
  await cache.removeMapListener(first, Filters.always())
  await cache.removeMapListener(second, Filters.always())
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2].fields[2], calls[1].fields[2])
  channel.entry({ ...entry, filters: [1n] })
  await cache.removeMapListener(first, 'k')
  await cache.addMapListener(first, 'k')
  await tick()
  assert.deepEqual(seen, ['first', 'k'])
})

const results = (...values) => ({ type: 'Map', value: values.map(([k, v]) => [payload(k), payload(v)]) })

test('view waits for both ACKs and repairs a change during the initial scan before publishing', async () => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const scan = Promise.withResolvers()
  const { cache, channel, calls } = fixture((_, id) =>
    [first.promise, second.promise, scan.promise, results(['k', 6])][Number(id) - 1] ?? absent)
  const opening = cache.view(Filters.always())
  await tick()
  assert.deepEqual(calls.map(m => m.typeId), [12])
  first.resolve(absent)
  await tick()
  assert.deepEqual(calls.map(m => m.typeId), [12, 12])
  second.resolve(absent)
  await tick()
  assert.deepEqual(calls.map(m => m.typeId), [12, 12, 41])
  channel.entry({ ...lifecycle(body(fields)).change, filters: [0n, 2n] })
  scan.resolve(results(['k', 1]))
  const view = await opening
  assert.equal(view.get('k'), 6)
  assert.equal(calls[3].typeId, 41)
  await view.close()
  assert.deepEqual(calls.slice(4).map(m => m.typeId), [12, 12])
})

test('a local bulk write fences only submitted keys even without events', async () => {
  const ack = Promise.withResolvers()
  let count = 0
  const { cache } = fixture(msg => {
    if (msg.typeId === 7) return ack.promise
    if (msg.typeId !== 21) return absent
    return ++count === 1 ? results(['a', 0], ['b', false]) : results(['a', count])
  })
  const front = await cache.near()
  await front.getAll(['a', 'b'])
  const pending = cache.setAll(new Map([['a', 3]]))
  assert.equal(front.stats.residentEntries, 1)
  assert.equal(await front.get('b'), false)
  assert.equal(await front.get('a'), 2)
  assert.equal(front.stats.bypasses, 1)
  ack.resolve(absent)
  await pending
  assert.equal(await front.get('a'), 3)
  assert.equal(front.stats.residentEntries, 2)
  await front.close()
})
