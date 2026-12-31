/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { describe, it } = require('mocha')
const { BytesValue } = require('google-protobuf/google/protobuf/wrappers_pb')
const { Processors: P, Filters: F, PriorityProcessor, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')
const { fixture } = require('./near/fixture')
const { Entry } = require('../lib/grpc/messages_pb')
const tick = () => new Promise(resolve => setImmediate(resolve))
const pair = () => P.nop().andThen(P.extract())
const objectArray = value => ({ type: 'Object[]', value })
function node (value) {
  if (Array.isArray(value)) return objectArray(value.map(node))
  if (value === null) return { type: 'null' }
  return { type: typeof value === 'boolean' ? 'Boolean' : 'Integer', value }
}

for (const codec of [new util.JSONSerializer(), new PofContext()]) {
  describe(codec.format + ' composite processor results', () => {
    const bytes = value => codec.format === 'pof' ? new PofSerializer().serialize(node(value)) : codec.serialize(value)
    function setup () {
      const { cache, ...rest } = fixture(codec)
      const calls = []
      cache.client.invoke = (request, metadata, options, done) => calls.push({ request, done })
      cache.client.invokeAll = request => {
        const stream = new EventEmitter()
        stream.cancel = () => { stream.cancelled = true }
        calls.push({ request, stream })
        return stream
      }
      return { cache, calls, ...rest }
    }
    async function unary (processor, raw, expected) {
      const { cache, calls } = setup()
      const result = cache.invoke('one', processor)
      calls[0].done(null, new BytesValue().setValue(raw))
      if (expected === undefined) await assert.rejects(result, /composite processor result/i)
      else assert.deepEqual(await result, expected)
    }

    it('rejects scalar, null, missing, short and long replies for a known composite', async () => {
      for (const invalid of [null, false, 7, [], [true], [true, 7, null]]) {
        await unary(pair(), bytes(invalid))
      }
      await unary(pair(), Buffer.alloc(0))
      await unary(pair(), bytes([true, null]), [true, null])
    })

    it('checks nested composites through conditional and priority wrappers', async () => {
      const nested = P.nop().andThen(new PriorityProcessor(pair().when(F.always())))
      for (const invalid of [[true, false], [true, []], [true, [true]], [true, [true, 7, 8]]]) {
        await unary(nested, bytes(invalid))
      }
      await unary(nested, bytes([true, null]), [true, null])
      await unary(nested, bytes([true, [true, 7]]), [true, [true, 7]])
      await unary(new PriorityProcessor(pair().when(F.never())), bytes(null), null)
      await unary(pair().when(F.never()), Buffer.alloc(0), null)
      await unary(new PriorityProcessor(pair()), bytes(null))
    })

    it('captures the submitted shape before the application can mutate its processor', async () => {
      const { cache, calls } = setup()
      const p = pair()
      const result = cache.invoke('one', p)
      p.processors.push(P.nop())
      calls[0].done(null, new BytesValue().setValue(bytes([true, 7])))
      assert.deepEqual(await result, [true, 7])
    })

    it('rejects the entire bulk result after a malformed row, keeps fences to terminal and permits omitted rows', async () => {
      const { cache, calls, single } = setup()
      const near = await cache.near()
      const warm = near.get('one'); single[0].found(7); await warm
      let settled = false
      const result = cache.invokeAll(['one', 'other'], pair())
      const rejected = assert.rejects(result, /composite processor result/i).then(() => { settled = true })
      const stream = calls[0].stream
      const row = (key, result) => new Entry().setKey(codec.serialize(key)).setValue(bytes(result))
      stream.emit('data', row('one', [true, 7]))
      stream.emit('data', row('other', [true]))
      await tick()
      assert.equal(settled, false)
      const pending = near.get('one'); single[1].found(8); assert.equal(await pending, 8)
      stream.emit('end'); await rejected
      assert.equal(stream.cancelled, undefined)
      const fresh = near.get('one'); assert.equal(single.length, 3); single[2].found(9); assert.equal(await fresh, 9)
      const next = cache.invokeAll(['one', 'other'], pair())
      calls[1].stream.emit('data', row('one', [true, 9]))
      calls[1].stream.emit('end')
      const map = await next
      assert.equal(map.size, 1); assert.deepEqual(map.get('one'), [true, 9])
      const empty = cache.invokeAll(F.never(), pair())
      calls[2].stream.emit('end'); assert.equal((await empty).size, 0)
      await near.close()
    })

    if (codec.format === 'json') it('rejects a malformed unary reply before application decoding', async () => {
      const original = codec.deserialize
      let decoded = 0
      codec.deserialize = function (data) { decoded++; return original.call(this, data) }
      try {
        await unary(pair(), bytes([true]))
        assert.equal(decoded, 0)
        await unary(pair(), bytes([true, null]), [true, null])
        assert.equal(decoded, 1)
      } finally { codec.deserialize = original }
    })

    if (codec.format === 'pof') it('requires nonuniform Object[] for POF composites', async () => {
      const wire = new PofSerializer()
      for (const value of [
        { type: 'List', value: [node(true), node(7)] },
        { type: 'Object[]', elementType: 'String', value: [{ type: 'String', value: 'one' }, { type: 'String', value: 'two' }] },
        { type: 'int[]', value: [1, 7] }
      ]) await unary(pair(), wire.serialize(value))
      await unary(P.extract(), wire.serialize({ type: 'List', value: [node(true), node(7)] }), [true, 7])
    })

    it('leaves ordinary leaf results and transport errors unchanged', async () => {
      await unary(P.extract(), bytes(null), null)
      await unary(P.extract(), bytes([7]), [7])
      const { cache, calls } = setup()
      const failure = new Error('terminal denied')
      const result = cache.invoke('one', pair())
      calls[0].done(failure)
      await assert.rejects(result, error => error === failure)
    })
  })
}

describe('serialized composite result plans', () => {
  it('uses the final JSON control once, including custom rewrites and opaque leaves', async () => {
    const codec = new util.JSONSerializer()
    const { cache } = fixture(codec)
    let count = 0
    const custom = { toJSON () { count++; return { '@class': 'util.processor.CompositeProcessor', processors: [P.nop(), P.extract()] } } }
    let raw = codec.serialize([true])
    cache.client.invoke = (request, metadata, options, done) => {
      assert.equal(JSON.parse(Buffer.from(request.getProcessor_asU8()).subarray(1)).processors.length, 2)
      done(null, new BytesValue().setValue(raw))
    }
    await assert.rejects(cache.invoke('one', custom), /composite processor result/)
    assert.equal(count, 1)
    raw = codec.serialize([true, null])
    assert.deepEqual(await cache.invoke('one', custom), [true, null])
    assert.equal(count, 2)
    cache.client.invoke = (request, metadata, options, done) => done(null, new BytesValue().setValue(codec.serialize(7)))
    assert.equal(await cache.invoke('one', { '@class': 'example.CustomProcessor', processors: [pair()] }), 7)
    const rewritten = pair()
    rewritten.toJSON = () => ({ '@class': 'processor.ExtractorProcessor', extractor: { '@class': 'extractor.IdentityExtractor' } })
    assert.equal(await cache.invoke('one', rewritten), 7)
  })

  it('owns the encoded processor bytes while readiness is delayed', async () => {
    class RetainedSerializer extends util.JSONSerializer {
      serializeControl (kind, value) { this.last = super.serializeControl(kind, value); return this.last }
    }
    const codec = new RetainedSerializer()
    const { cache } = fixture(codec)
    let ready
    cache.client.waitForReady = (deadline, callback) => { ready = callback }
    const result = cache.invoke('one', pair())
    const original = Buffer.from(codec.last)
    codec.last.fill(0)
    cache.client.invoke = (request, metadata, options, done) => {
      assert.deepEqual(Buffer.from(request.getProcessor_asU8()), original)
      done(null, new BytesValue().setValue(codec.serialize([true, null])))
    }
    ready()
    assert.deepEqual(await result, [true, null])
  })

  it('validates all nested POF structure before any registered application factory', async () => {
    let readers = 0
    class Value { constructor () { this.kind = 'value' } }
    const codec = new PofContext([{ typeId: 10020, version: 0, ctor: Value, properties: [], create: () => { readers++; return new Value() } }])
    const { cache } = fixture(codec)
    const wire = new PofSerializer()
    const value = wire.deserialize(codec.serialize(new Value()))
    let raw = wire.serialize(objectArray([value, node(7)]))
    cache.client.invoke = (request, metadata, options, done) => done(null, new BytesValue().setValue(raw))
    await assert.rejects(cache.invoke('one', P.extract().andThen(pair())), /composite processor result/)
    assert.equal(readers, 0)
    raw = wire.serialize(objectArray([value, node([true, null])]))
    const result = await cache.invoke('one', P.extract().andThen(pair()))
    assert.ok(result[0] instanceof Value)
    assert.deepEqual(result[1], [true, null])
    assert.equal(readers, 1)
  })
})
