/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Filters, Processors, Extractors } = require('../../lib')
const { PofContext } = require('../../lib/pof-context')
const { PofSerializer } = require('../../lib/pof')
const { Keys } = require('../../lib/internal/extend/keys')
const { createCache } = require('../../lib/internal/extend/cache')
const { frame, FrameReader, binary, yes } = require('../../lib/internal/extend/protocol')
const wire = new PofSerializer()
const nil = { type: 'null' }
const body = data => new FrameReader().push(data)
const compact = value => ({ type: 'Compact', value })
const entryPartial = (pairs, cookie) => [[2, compact(2)], [5, { type: 'Map', value: pairs }],
  ...(cookie ? [[6, binary(cookie)]] : []), [7, nil], [8, nil]]
const partial = (keys, cookie) => [[2, compact(1)], [4, { type: 'List', value: keys }],
  ...(cookie ? [[6, binary(cookie)]] : []), [7, nil], [8, nil]]

function scripted (answer) {
  const codec = new PofContext()
  const calls = []
  let active = true
  let epoch = 0
  let admissions = 0
  const channel = {
    keys: new Keys(codec, () => 'tenant'),
    check () { if (!active) throw new Error('released') },
    guard () {
      const before = epoch
      return () => { channel.check(); if (before !== epoch) throw new Error('query generation changed') }
    },
    async release () { active = false },
    async execute (action, signal = new AbortController().signal) {
      admissions++
      return action(async (build, mutation) => {
        const id = BigInt(calls.length + 1)
        const request = build(7, id, 11)
        const control = wire.deserializeRaw(body(request.bytes).subarray(1))
        calls.push(control)
        const fields = await answer(control, id, mutation, codec)
        return request.read(body(frame(7, [41, 55].includes(control.typeId) ? 1000 : 0, 11,
          [[0, { type: 'Long', value: id }], ...fields])))
      }, signal)
    }
  }
  const { cache } = createCache('test', channel, codec, () => {})
  return { cache, calls, codec, channel, advance () { epoch++ }, get admissions () { return admissions } }
}
const collect = async rows => { const result = []; for await (const row of rows) result.push(row); return result }

test('key streams and collections request only keys on every fragment and retain full widths', async () => {
  for (const kind of ['stream', 'filtered', 'unfiltered']) {
    const s = scripted((request, id, mutation, codec) => {
      assert.equal(request.typeId, 41)
      assert.equal(mutation, false)
      assert.deepEqual(request.fields.find(([n]) => n === 2), [2, yes])
      if (id === 1n) return partial([binary(codec.serialize(42)), binary(codec.serialize(42n))], Buffer.of(9))
      assert.deepEqual(request.fields.find(([n]) => n === 3), [3, binary(Buffer.of(9))])
      return partial([binary(new Keys(codec, () => 'tenant').freeze('mapped-null').routed)])
    })
    const rows = kind === 'stream' ? s.cache.streamKeys() : await s.cache.keys(kind === 'filtered' ? Filters.always() : undefined)
    assert.deepEqual(await collect(rows), [42, 42n, 'mapped-null'])
    assert.equal(s.admissions, 1)
    assert.equal(s.calls.length, 2)
  }
})

test('restricted membership distinguishes absent and mapped null without reading any values', async () => {
  const s = scripted((request, id, mutation, codec) => {
    assert.equal(new Map(request.fields).has(2), false)
    return entryPartial([[binary(codec.serialize('mapped-null')), binary(codec.serialize(null))]])
  })
  const reads = []
  const decode = s.codec.deserialize.bind(s.codec)
  s.codec.deserialize = bytes => { const value = decode(bytes); reads.push(value); return value }
  assert.deepEqual(await collect(s.cache.streamKeys(Filters.always().forKeys(new Set(['mapped-null', 'missing'])))), ['mapped-null'])
  assert.ok(!reads.includes(null))
})

for (const kind of ['duplicate', 'decorated duplicate', 'unrequested', 'map', 'array', 'wrong format', 'wrong property', 'nonbinary', 'cookie repeat', 'cookie oversize']) {
  test('key transfer rejects ' + kind + ' before application projection', async () => {
    const s = scripted((request, id, mutation, codec) => {
      if (id === 1n) return kind === 'unrequested'
        ? entryPartial([[binary(codec.serialize('a')), binary(codec.serialize(null))]], Buffer.of(1))
        : partial([binary(codec.serialize('a'))], Buffer.of(1))
      const b = binary(codec.serialize('b'))
      switch (kind) {
        case 'duplicate': return partial([binary(codec.serialize('a'))])
        case 'decorated duplicate': return partial([binary(new Keys(new PofContext(), () => 'tenant').freeze('a').routed)])
        case 'unrequested': return entryPartial([[binary(codec.serialize('foreign')), binary(codec.serialize(null))]])
        case 'map': return [[2, compact(1)], [4, { type: 'Map', value: [] }], [7, nil], [8, nil]]
        case 'array': return [[2, compact(1)], [4, { type: 'Object[]', value: [b] }], [7, nil], [8, nil]]
        case 'wrong format': return [[2, compact(2)], [4, { type: 'List', value: [b] }], [7, nil], [8, nil]]
        case 'wrong property': return [[2, compact(1)], [5, { type: 'List', value: [b] }], [7, nil], [8, nil]]
        case 'nonbinary': return partial([{ type: 'String', value: 'b' }])
        case 'cookie repeat': return partial([b], Buffer.of(1))
        case 'cookie oversize': return partial([b], Buffer.alloc(65537))
      }
    })
    let reads = 0
    const read = s.codec.deserialize.bind(s.codec)
    s.codec.deserialize = bytes => { reads++; return read(bytes) }
    await assert.rejects(s.cache.streamKeys(kind === 'unrequested' ? Filters.always().forKeys(new Set(['a', 'b'])) : undefined).next())
    assert.equal(reads, 0)
  })
}

for (const retire of ['release', 'generation', 'cancel']) {
  for (const kind of ['keys', 'entries', 'filtered']) {
    test('buffered ' + kind + ' rows stop after ' + retire, async () => {
      const stop = new AbortController()
      const s = scripted((request, id, mutation, codec) => {
        const keys = ['a', 'b'].map(k => binary(codec.serialize(k)))
        if (new Map(request.fields).get(2)?.value === true) return partial(keys)
        return [[2, compact(2)], [5, { type: 'Map', value: keys.map(k => [k, binary(codec.serialize(1))]) }], [7, nil], [8, nil]]
      })
      const rows = kind === 'keys' ? s.cache.streamKeys(undefined, { signal: stop.signal })
        : kind === 'entries' ? s.cache.streamEntries(undefined, { signal: stop.signal })
          : (await s.cache.keys(Filters.always())).iterator({ signal: stop.signal })
      assert.equal((await rows.next()).done, false)
      if (retire === 'release') await s.cache.release()
      else if (retire === 'generation') s.advance()
      else stop.abort(new Error('caller stopped'))
      await assert.rejects(rows.next(), /released|generation|stopped|inactive/)
      assert.equal(s.calls.length, 1)
    })
  }
}

test('entry and filtered invocation retain their distinct existing response shapes', async () => {
  const s = scripted((request, id, mutation, codec) => {
    const map = { type: 'Map', value: [[binary(codec.serialize('a')), binary(codec.serialize(null))]] }
    if (request.typeId === 41) {
      assert.equal(new Map(request.fields).has(2), false)
      return [[2, compact(2)], [5, map], [7, nil], [8, nil]]
    }
    assert.equal(request.typeId, 55)
    assert.equal(mutation, true)
    return [[3, map], [7, nil], [8, nil]]
  })
  assert.deepEqual(await collect(s.cache.streamEntries()), [{ key: 'a', value: null }])
  assert.equal((await s.cache.invokeAll(Filters.always(), Processors.extract())).get('a'), null)
})

test('a changed query epoch prevents the next opaque continuation from dispatching', async () => {
  const s = scripted((request, id, mutation, codec) => {
    s.advance()
    return partial([binary(codec.serialize('a'))], Buffer.of(1))
  })
  await assert.rejects(s.cache.streamKeys().next(), /generation/)
  assert.equal(s.calls.length, 1)
})

// Legacy storage can expand an InKeySetFilter's optimized candidate set with
// requested-but-absent keys. Retain the existing bounded entry selection.
test('restricted key scans freeze operands, transfer entries and never decode discarded values', async () => {
  const bytes = Buffer.of(1, 2)
  const keys = new Set([42, 42n, bytes, 'missing'])
  const predicate = Filters.isNull(Extractors.identity()).forKeys(keys)
  let frozen
  const unknown = binary(wire.serialize({ type: 'UserType', typeId: 9999, version: 0, fields: [] }))
  const s = scripted((request, id, mutation, codec) => {
    assert.deepEqual(new Map(request.fields).get(1), frozen)
    assert.equal(new Map(request.fields).has(2), false)
    if (id === 1n) return entryPartial([[binary(codec.serialize(42)), unknown], [binary(codec.serialize(42n)), unknown]], Buffer.of(3))
    return entryPartial([[binary(new Keys(codec, () => 'tenant').freeze(Buffer.of(1, 2)).routed), binary(codec.serialize(null))]])
  })
  let writes = 0
  const encode = s.codec.serializeControl.bind(s.codec)
  s.codec.serializeControl = (...args) => {
    writes++
    const result = encode(...args)
    frozen = wire.deserialize(result)
    keys.clear(); bytes.fill(9)
    return result
  }
  assert.deepEqual(await collect(s.cache.streamKeys(predicate)), [42, 42n, Buffer.of(1, 2)])
  assert.equal(writes, 1)
  assert.equal(s.calls.length, 2)
})

for (const fault of ['duplicate', 'undecorated duplicate', 'nonbinary value', 'malformed frame']) {
  test('restricted discarded values retain transfer validation: ' + fault, async () => {
    const s = scripted((request, id, mutation, codec) => {
      if (id === 1n) return entryPartial([[binary(codec.serialize('a')), binary(codec.serialize(null))]], Buffer.of(1))
      if (fault === 'duplicate') return entryPartial([[binary(codec.serialize('a')), binary(codec.serialize(1))]])
      if (fault === 'undecorated duplicate') return entryPartial([[binary(new Keys(new PofContext(), () => 'tenant').freeze('a').routed), binary(codec.serialize(1))]])
      return entryPartial([[binary(codec.serialize('b')), fault === 'nonbinary value' ? nil : binary(Buffer.of(21))]])
    })
    let reads = 0
    s.codec.deserialize = () => { reads++; throw new Error('application decode') }
    await assert.rejects(s.cache.streamKeys(Filters.always().forKeys(new Set(['a', 'b']))).next())
    assert.equal(reads, 0)
    assert.equal(s.calls.length, 2)
  })
}

test('restricted entry and processor queries retain their original InKeySet control', async () => {
  const s = scripted((request, id, mutation, codec) => {
    assert.equal(new Map(request.fields).get(1).typeId, 72)
    const map = { type: 'Map', value: [[binary(codec.serialize('a')), binary(codec.serialize(null))]] }
    return request.typeId === 41 ? [[2, compact(2)], [5, map], [7, nil], [8, nil]]
      : [[3, map], [7, nil], [8, nil]]
  })
  const predicate = Filters.always().forKeys(new Set(['a', 'missing']))
  assert.deepEqual(await collect(s.cache.streamEntries(predicate)), [{ key: 'a', value: null }])
  assert.equal((await s.cache.invokeAll(predicate, Processors.extract())).get('a'), null)
})
