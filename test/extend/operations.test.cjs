/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Aggregators, Extractors, Filters, InverseComparator, Processors, SafeComparator,
  Session, UncertainMutationError, pof } = require('../../lib')
const { PofContext } = require('../../lib/pof-context')
const { PofSerializer } = require('../../lib/pof')
const { Keys, canonical } = require('../../lib/internal/extend/keys')
const { createCache } = require('../../lib/internal/extend/cache')
const { frame, FrameReader, binary, lifecycle } = require('../../lib/internal/extend/protocol')
const { expiry, checkBudget, maxRows } = require('../../lib/internal/extend/operations')

const codec = new PofContext()
const wire = new PofSerializer()
const absent = { type: 'null' }
const bytes = v => codec.serialize(v)
const long = value => ({ type: 'Long', value })
const body = input => new FrameReader().push(input)
const map = pairs => ({ type: 'Map', value: pairs })
const row = (key, value) => [binary(bytes(key)), binary(bytes(value))]
const result = value => [[3, value]]
const query = (pairs, token) => [
  [2, { type: 'Compact', value: 2 }], [5, map(pairs)],
  ...(token ? [[6, binary(token)]] : []), [7, absent], [8, absent]
]

// Exercise the public cache methods and actual request/response codecs, with
// full control of each returned channel, request ID and partial result.
function scripted (answer) {
  const calls = []
  let admissions = 0
  const channel = {
    keys: new Keys(codec),
    check () {},
    guard () { return () => {} },
    invalidateReads () {},
    async execute (action, signal = new AbortController().signal) {
      admissions++
      return action(async (build, mutation) => {
        const id = BigInt(calls.length + 1)
        const request = build(7, id)
        const raw = body(request.bytes)
        assert.equal(raw[0], 7)
        const control = wire.deserializeRaw(raw.subarray(1))
        assert.deepEqual(control.fields[0], [0, long(id)])
        calls.push(control)
        const reply = await answer(control, id, mutation)
        const partial = control.typeId === 41 || control.typeId === 55
        return request.read(body(frame(reply.channel ?? 7, reply.type ?? (partial ? 1000 : 0),
          reply.version ?? 10, [[0, long(reply.id ?? id)], ...reply])))
      }, signal)
    }
  }
  const { cache } = createCache('test', channel, codec, () => {})
  return { calls, cache, get admissions () { return admissions } }
}

test('association decorates only the outer key, using an independent key copy', () => {
  const original = Buffer.of(13, 21, 1)
  const associated = new Keys(codec, copy => {
    copy.fill(0)
    return 'north'
  })
  const key = associated.freeze(original)
  const plain = new Keys(codec)
  const tenant = plain.freeze('north')
  assert.deepEqual(original, Buffer.of(13, 21, 1))
  assert.deepEqual(key.routed.subarray(0, -key.frame.length), tenant.routed.subarray(0, -tenant.frame.length))
  assert.deepEqual(canonical(key.routed), bytes(original))
  assert.deepEqual(canonical(key.frame), key.frame)
  assert.deepEqual(new Keys(codec, () => null).freeze(0), plain.freeze(0))
  for (const invalid of ['0d', '0d0015', '0d000d001564', '0d80001564', '0dffffffff0f1564', '011564']) {
    assert.throws(() => canonical(Buffer.from(invalid, 'hex')))
  }
})

test('routing stays opt-in and belongs only to Extend sessions', async () => {
  assert.throws(() => new Session({ keyAssociation: () => 0 }), TypeError)
  await assert.rejects(Session.connect({ transport: 'extend', address: '127.0.0.1:1',
    plaintext: true, format: 'pof', keyAssociation: true }), TypeError)
})

test('freeze bulk pairs and every routed target before encoding any values', async () => {
  const later = Buffer.of(2)
  const map = new Map([[Buffer.of(1), 10], [later, 20]])
  const script = scripted(() => result(absent))
  const serialize = codec.serialize.bind(codec)
  const expected = Array.from(map, ([k, v]) => [bytes(k), bytes(v)])
  codec.serialize = value => {
    if (value === 10) {
      later.fill(9)
      map.clear()
      map.set(Buffer.of(3), 99)
    }
    return serialize(value)
  }
  try {
    await script.cache.setAll(map)
    assert.equal(map.size, 1)
    const [request] = script.calls
    assert.equal(request.typeId, 7)
    const entries = request.fields[1][1].value
    assert.deepEqual(entries.map(([k, v]) => [canonical(k.value), Buffer.from(v.value)]), expected)
  } finally {
    delete codec.serialize
  }
})

test('local expiry, identity, control and size checks precede channel admission', async () => {
  const s = scripted(() => assert.fail('unexpected dispatch'))
  const cache = s.cache
  assert.equal(expiry(-1), -1)
  assert.equal(expiry(2147483647), 2147483647)
  for (const n of [null, true, -2, 0.5, Infinity, 2147483648]) {
    await assert.rejects(cache.setAll(new Map(), n), RangeError)
    await assert.rejects(cache.setIfAbsent(1, 2, n), RangeError)
  }
  assert.throws(() => checkBudget(maxRows + 1, 0), RangeError)
  assert.throws(() => checkBudget(1, 16 * 1024 * 1024 + 1), RangeError)
  const same = [Buffer.of(1), Buffer.of(1)]
  await assert.rejects(cache.getAll(same), /Duplicate/)
  await assert.rejects(cache.setAll(new Map(same.map(k => [k, null]))), /Duplicate/)
  await assert.rejects(cache.encoded().setAll(new Map([[1, bytes(3)]])), TypeError)
  assert.throws(() => cache.streamKeys(undefined, { comparator: new SafeComparator() }), /comparator/)
  await assert.rejects(cache.entries(Filters.always(), {}), TypeError)
  await assert.rejects(cache.invokeAll(Filters.always().associatedWith('a'), Processors.extract()), /query-only/)
  await assert.rejects(cache.aggregate(Filters.always().associatedWith('a'), Aggregators.count()), /query-only/)
  await assert.rejects(cache.invoke('a', Filters.always()), TypeError)
  await assert.rejects(cache.aggregate(Processors.extract()), TypeError)
  await assert.rejects(cache.addIndex(Extractors.identity(), false, new SafeComparator()), TypeError)
  await cache.setAll(new Map())
  assert.equal((await cache.getAll([])).size, 0)
  assert.equal((await cache.invokeAll([], Processors.extract())).size, 0)
  assert.equal(await (await cache.entries(Filters.always().forKeys(new Set()))).size, 0)
  assert.equal(s.admissions, 0)
})

test('typed and frame reads retain missing, null, Int32 and Int64 membership', async () => {
  const s = scripted(() => result(map([row(1, null), row(1n, 0n)])))
  const keys = [1n, 1, 'absent']
  const found = await s.cache.getAll(keys)
  assert.equal(found.size, 2)
  assert.equal(found.get(1n), 0n)
  assert.equal(found.get(1), null)
  assert.equal(found.has('absent'), false)
  const frames = await s.cache.encoded().getAll(keys)
  assert.deepEqual(frames.get(1).toBuffer(), pof.encode(null).toBuffer())
  assert.deepEqual(frames.get(1n).toBuffer(), pof.encode(0n).toBuffer())
})

test('validate the entire reply before projecting bulk, processor or query values', async () => {
  const key = new Keys(codec).freeze('a')
  const decorated = [binary(key.routed), binary(bytes(7))]
  const foreign = row('unrequested', 8)
  for (const invalid of [decorated, foreign]) {
    const pairs = [row('a', 6), invalid]
    const s = scripted(() => result(map(pairs)))
    await assert.rejects(s.cache.getAll(['a']), /Duplicate|Unexpected/)
    await assert.rejects(s.cache.encoded().getAll(['a']), /Duplicate|Unexpected/)
    await assert.rejects(s.cache.invokeAll(['a'], Processors.extract()), /Duplicate|Unexpected/)
    const q = scripted((_, id) => id === 1n ? query([pairs[0]], Buffer.of(5)) : query([invalid]))
    const iter = q.cache.streamValues(Filters.always().forKeys(new Set(['a'])))
    await assert.rejects(iter.next(), /Duplicate|Unexpected/)
    assert.equal(q.admissions, 1)
    assert.equal(q.calls.length, 2)
  }
})

test('forward opaque query cookies within one admission and retain keys through sorting', async () => {
  const token = Buffer.of(0, 255, 13)
  const s = scripted((control, id) => {
    assert.equal(control.typeId, 41)
    if (id === 1n) return query([row('b', 3n), row('z', null)], token)
    assert.deepEqual(Buffer.from(control.fields[2][1].value), token)
    return query([row('a', 3n), row('x', 9007199254740993n)])
  })
  const entries = await s.cache.entries(Filters.always(), new InverseComparator())
  assert.deepEqual(Array.from(entries, item => item.key), ['x', 'a', 'b', 'z'])
  assert.equal(s.admissions, 1)
  assert.equal(s.calls.length, 2)
})

test('reject incomplete, corrupt and mismatched partials before returning any rows', async () => {
  for (const bad of [
    [], result(map([])), query([]).slice(0, -1), query([], Buffer.alloc(0)), query([], Buffer.alloc(65537)),
    ...[{ channel: 8 }, { id: 12n }, { type: 0 }, { version: 9 }].map(change => Object.assign(query([]), change)),
    [[1, { type: 'Compact', value: true }], [3, { type: 'String', value: 'private message' }]]
  ]) {
    const s = scripted((_, id) => id === 1n ? query([row('a', 1)], Buffer.of(1)) : bad)
    await assert.rejects(s.cache.streamEntries().next(), e => !e.message.includes('private message'))
    assert.equal(s.calls.length, 2)
  }
  const stalled = scripted(() => query([], Buffer.of(77)))
  await assert.rejects(stalled.cache.entries(Filters.always()), /continuation/)
  assert.equal(stalled.calls.length, 2)
})

test('partial invocation never replays a committed fragment after cancellation or loss', async () => {
  for (const cancel of [true, false]) {
    const stop = new AbortController()
    const s = scripted((request, id, mutation) => {
      assert.equal(request.typeId, 55)
      assert.equal(mutation, true)
      if (id === 2n) throw new Error('connection lost')
      if (cancel) stop.abort()
      return [[3, map([row('a', null)])], [6, binary(Buffer.of(4))], [7, absent], [8, absent]]
    })
    await assert.rejects(s.cache.invokeAll(Processors.extract(), stop.signal), UncertainMutationError)
    assert.equal(s.calls.length, cancel ? 1 : 2)
    assert.equal(s.admissions, 1)
  }
})

test('processor and aggregate containers follow the submitted plan', async () => {
  const s = scripted(() => result(binary(bytes(1))))
  const read = Processors.extract()
  await assert.rejects(s.cache.invoke('k', read.andThen(read)), /[Cc]omposite/)
  const count = Aggregators.count()
  await assert.rejects(s.cache.aggregate(count.andThen(count)), /Invalid POF aggregation result shape/)
  const selected = scripted(() => result(binary(wire.serialize(map([[{ type: 'String', value: 'foreign' }, absent]])))))
  await assert.rejects(selected.cache.aggregate(['k'], Aggregators.reduce(Extractors.identity())), /[Uu]nexpected|[Rr]educer/)
})

test('recognize only the dedicated truncate marker and channel-zero deactivation', () => {
  const truncate = Buffer.from('070d0a004100026403640464076140', 'hex')
  const close = Buffer.from('001404004107016440', 'hex')
  assert.deepEqual(lifecycle(truncate), { kind: 'truncate', id: 7 })
  assert.deepEqual(lifecycle(close), { kind: 'closed', id: 7 })
  for (const data of ['070d0a004101026403640464076140', '070d0a00410002640364046440', '001405004107016440']) {
    assert.throws(() => lifecycle(Buffer.from(data, 'hex')))
  }
  const reader = new FrameReader()
  const packet = Buffer.concat([Buffer.of(truncate.length), truncate, Buffer.of(close.length), close])
  const first = reader.read(packet)
  assert.deepEqual(first.body, truncate)
  assert.deepEqual(reader.read(packet.subarray(first.used)).body, close)
})
