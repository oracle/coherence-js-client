/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const {
  util, BinaryQuantIndex, BitVector, ByteVector, DocumentChunk, Extractors, Filters,
  FloatVector, PofFrame, Processors, QueryResult, SimilaritySearch
} = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')
const { BytesValue } = require('google-protobuf/google/protobuf/wrappers_pb')
const { fixture } = require('./near/fixture')
const { CompositeKey, keyType } = require('./pof/portable')
const fixtures = require('./pof/fixtures')
const frames = fixtures('Vector', 'dfa95c1005fe58f8231c5270a18ce2eb7ec19a5fd7d9d8dafd49005165baea5b')
const pof = new PofContext([keyType])
const requests = new util.RequestFactory('vectors', '', pof)
const identity = Extractors.identity()
const f = new FloatVector([1, -0.5, 0])
const b = new ByteVector([1, -128, 127])
const bits = new BitVector(Buffer.from('01807f00000000ff01', 'hex'))
const doc = new DocumentChunk('example', { page: 7, title: 'abc' }, f)
const wire = new PofSerializer()

describe('POF vectors and similarity search', () => {
  it('matches all 22 Java frames through the JS value, request and result paths', () => {
    const actual = {}
    const values = {
      float: f, byte: b, bits, zeroBits: new BitVector(Buffer.from([0])), document: doc,
      plain: new DocumentChunk('plain'), empty: new DocumentChunk('')
    }
    for (const [name, value] of Object.entries(values)) {
      actual[name] = requests.put('k', value).getValue_asU8()
      assert.deepEqual(new PofContext().deserialize(frames[name]), value)
      assert.deepEqual(pof.serialize(pof.deserialize(frames[name])), frames[name])
    }

    for (const [name, index] of Object.entries({
      index: new BinaryQuantIndex('vector', 4), identityIndex: new BinaryQuantIndex(identity)
    })) {
      actual[name] = requests.addIndex(index).getExtractor_asU8()
      assert.deepEqual(Buffer.from(requests.removeIndex(index).getExtractor_asU8()), frames[name])
    }
    const filter = Filters.equal('text', 'example')
    const searches = {
      cosine: new SimilaritySearch('vector', f, 2),
      inner: new SimilaritySearch(identity, b, 25, { algorithm: 'innerProduct', bruteForce: true }),
      l2: new SimilaritySearch('vector', f, 3, { algorithm: 'l2Squared', filter: Filters.always() }),
      bitSearch: new SimilaritySearch(identity, bits, 1),
      alwaysBrute: new SimilaritySearch('vector', f, 2, { filter: Filters.always(), bruteForce: true }),
      filtered: new SimilaritySearch('vector', f, 2, { filter, bruteForce: true }),
      plainFilter: new SimilaritySearch('vector', f, 2, { filter }),
      brute: new SimilaritySearch('vector', f, 2, { bruteForce: true })
    }
    for (const [name, search] of Object.entries(searches)) actual[name] = requests.aggregate(search).getAggregator_asU8()

    const rows = [new QueryResult(0, 1, f), new QueryResult(0.125, 1n, doc), new QueryResult(2, 's', b)]
    const results = { zero: rows[0], fraction: rows[1], integral: rows[2], null: new QueryResult(-1, 's', null), results: rows }
    for (const [name, expected] of Object.entries(results)) {
      assert.deepEqual(pof.deserializeResult(frames[name]), expected)
      assert.throws(() => pof.deserialize(frames[name]), /POF/)
      actual[name] = wire.serialize(wire.deserialize(frames[name]))
    }
    fixtures.checkFrames(frames, actual)
    for (const frame of Object.values(frames)) assert.deepEqual(new PofFrame(frame).toBuffer(), frame)
  })

  it('retains typed arrays and canonical BitSet words without borrowing input buffers', () => {
    const floats = new Float32Array([1 / 3, -0])
    const vector = new FloatVector(floats)
    floats[0] = 0
    assert.deepEqual(pof.deserialize(pof.serialize(vector)).array, new Float32Array([1 / 3, -0]))
    const bytes = Buffer.from([1, 128, 127])
    const owned = new ByteVector(bytes)
    const padded = new BitVector(Buffer.concat([bytes, Buffer.alloc(16)]))
    bytes.fill(0)
    assert.deepEqual(owned, b)
    assert.deepEqual(padded.bits, Uint8Array.of(1, 128, 127))
    assert.deepEqual(pof.deserialize(pof.serialize(padded)), padded)
    assert.deepEqual(pof.deserialize(frames.zeroBits).bits, new Uint8Array())
    assert.deepEqual(pof.serialize(Buffer.from([1])), Buffer.from('154c0101', 'hex'))
    assert.deepEqual(pof.serialize(Uint8Array.of(1)), Buffer.from('15584b0101', 'hex'))
  })

  it('preserves a registered result key and document metadata including Long and null', () => {
    const key = new CompositeKey('west', 9007199254740993n)
    const value = new DocumentChunk('hello', { id: 1n, empty: null, active: false, owner: key })
    const node = wire.deserialize(frames.zero)
    node.fields = [[0, wire.deserialize(pof.serialize(key))], [2, wire.deserialize(pof.serialize(value))]]
    assert.deepEqual(pof.deserializeResult(wire.serialize(node)), new QueryResult(0, key, value))
  })

  it('validates vector dimensions, metadata and finite binary32 values locally', () => {
    for (const invalid of [[], [true], ['1'], [Number.NaN], [Infinity], [1e50], new Float64Array([1])]) {
      assert.throws(() => new FloatVector(invalid))
    }
    for (const invalid of [[], [1.5], [-129], [128], ['1'], [false]]) assert.throws(() => new ByteVector(invalid))
    assert.throws(() => new BitVector('01'))
    assert.throws(() => new FloatVector(new Float32Array(100000)))
    assert.throws(() => new BitVector(new Uint8Array(800000)))
    assert.throws(() => new DocumentChunk('x', {}, b))
    assert.throws(() => new DocumentChunk('x', new Map([[1, 2]])))
    assert.throws(() => new DocumentChunk('x', { [Symbol('key')]: true }))
    const bad = new FloatVector([1])
    bad.array[0] = Number.NaN
    assert.throws(() => pof.serialize(bad))
    assert.throws(() => pof.serialize(new DocumentChunk('x', { bad: {} })))
  })

  it('rejects malformed layouts, truncated arrays, invalid distances and excessive raw counts', () => {
    for (const hex of [
      '15a70e0000584b013f800040', '15a70e0000584b017f80000040', '15a20e0000584b010040',
      '15a70e0000584b003f40', '15a40e0000410240', '15b70e010064014e00025b0040',
      '15a80e000064026440', '15a80e00004101014e0161026440', '15a80e0000410140',
      '15a80e0000410101457ff0000000000000026440', '15a70e0000584b0040', '15a40e0000584b0040',
      '15b70e000064014e00025b0141016440', '15b70e000064014e00025b024e0161644e01616440'
    ]) assert.throws(() => pof.deserializeResult(Buffer.from(hex, 'hex')), undefined, hex)
    const bounded = new PofSerializer({ maxElements: 3 })
    assert.throws(() => bounded.deserialize(frames.float), /element count/)
    assert.throws(() => bounded.serialize(wire.deserialize(frames.float)), /element count/)
    assert.throws(() => new PofFrame(frames.bits.subarray(0, -2)), /Truncated/)
  })

  it('rejects unsupported queries, indexes and unsafe byte L2 before dispatch', () => {
    const restricted = Filters.always().forKeys(new Set(['a']))
    for (const search of [
      new SimilaritySearch('v', f, 0), new SimilaritySearch('v', f, 2 ** 31),
      new SimilaritySearch('v', f, 1, { algorithm: 'other' }), new SimilaritySearch('v', f, 1, { bruteForce: 1 }),
      new SimilaritySearch('v', b, 1, { algorithm: 'l2Squared' }), new SimilaritySearch('v', doc, 1),
      new SimilaritySearch('v', new BitVector(Buffer.from([0])), 1),
      new SimilaritySearch('v', f, 1, { filter: restricted }), new SimilaritySearch('v', f, 1, { filter: Filters.not(restricted) }),
      new SimilaritySearch('v', f, 1, { filter: Filters.event(Filters.always()) }),
      new SimilaritySearch(Extractors.multi('x,y'), f, 1)
    ]) assert.throws(() => requests.aggregate(search), /POF|ByteVector|BitVector|bruteForce/)
    for (const index of [
      new BinaryQuantIndex('v', 0), new BinaryQuantIndex('x,y'), new BinaryQuantIndex(Extractors.multi('v,w')),
      { '@class': 'coherence.hnsw.HnswIndex' }
    ]) {
      assert.throws(() => requests.addIndex(index), /POF/)
      assert.throws(() => requests.removeIndex(index), /POF/)
    }
    assert.throws(() => requests.addIndex(new BinaryQuantIndex('x'), true), /ordering/)
  })

  it('bounds aggregate vector payloads and rejects unknown options', () => {
    const big = new FloatVector(new Float32Array(50000))
    const document = new DocumentChunk('repeated', { one: big, two: big })
    assert.throws(() => pof.serialize(document), /element count/)
    assert.throws(() => new SimilaritySearch(identity, f, 1, { brute_force: true }), /options/)
    assert.throws(() => new SimilaritySearch(identity, f, 1, 'cosine'), /options/)
  })

  it('validates the entire similarity reply and refuses invalid searches before dispatch', async () => {
    const { cache } = fixture(pof)
    let calls = 0
    const answers = [frames.float, frames.results, frames.results]
    cache.client.aggregate = (req, meta, options, callback) => {
      callback(null, new BytesValue().setValue(answers[calls++]))
    }
    const search = new SimilaritySearch(identity, f, 1)
    await assert.rejects(cache.aggregate(new SimilaritySearch(identity, b, 1, { algorithm: 'l2Squared' })), /unsafe/)
    assert.equal(calls, 0)
    await assert.rejects(cache.aggregate(search), /Invalid POF similarity/)
    await assert.rejects(cache.aggregate(['a'], search), /Invalid POF similarity/)
    const rows = await cache.aggregate(Filters.always(), new SimilaritySearch(identity, f, 3))
    assert.deepEqual(rows.map(row => row.key), [1, 1n, 's'])
  })

  it('keeps vectors out of keys and prevents silent JSON fallback', () => {
    const search = new SimilaritySearch('v', f, 1)
    for (const key of [f, b, bits, doc]) {
      for (const make of [
        () => requests.put(key, 'v'), () => requests.containsKey(key), () => requests.getAll([key]),
        () => requests.aggregate([key], search), () => requests.invoke(key, Processors.touch()),
        () => requests.keySet(Filters.always().forKeys(new Set([key]))), () => requests.listenerTarget(key)
      ]) assert.throws(make, /cannot be cache keys/)
    }
    const json = new util.JSONSerializer()
    for (const value of [f, b, bits, doc, search, new BinaryQuantIndex('v')]) {
      assert.throws(() => json.serialize(value), /POF/)
    }
  })
})
