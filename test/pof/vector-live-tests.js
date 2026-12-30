/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { RequestError } = require('../../lib/v1/transport')
const { randomUUID } = require('node:crypto')
const { describe, it, beforeEach, afterEach } = require('mocha')
const {
  Session, Extractors, Filters, FloatVector, ByteVector, BitVector, DocumentChunk,
  BinaryQuantIndex, QueryResult, SimilaritySearch
} = require('../../lib')

const identity = Extractors.identity()
const x = new FloatVector([1, 0, 0])
const y = new FloatVector([0, 1, 0])
const first = new DocumentChunk('one', { page: 1 }, x)
const second = new DocumentChunk('two', {}, y)

for (const [storage, cacheProtocol] of [['pof', 'v0'], ['java', 'v0'], ['pof', 'v1'], ['java', 'v1']]) {
  const serverError = cacheProtocol === 'v1' ? RequestError : { code: 13 }
  describe(cacheProtocol + ' POF similarity search on ' + storage + ' storage', function () {
    this.timeout(15000)
    let session, cache
    beforeEach(() => {
      session = new Session({ cacheProtocol, format: 'pof' })
      cache = session.getCache(storage + '-js-vector-' + randomUUID())
    })
    afterEach(async () => { await session.close() })

    for (const [name, a, b] of [
      ['float', x, y],
      ['signed byte', new ByteVector([1, 0]), new ByteVector([0, 1])],
      ['bit', new BitVector(Buffer.from([1])), new BitVector(Buffer.from([2]))],
      ['document', first, second]
    ]) {
      it('ranks ' + name + ' values with typed keys and exact distances', async () => {
        const entries = new Map([[1, a], [1n, b]])
        await cache.setAll(entries)
        assert.deepEqual(new Map(await cache.getAll(entries.keys())), entries)
        const target = a instanceof DocumentChunk ? 'vector' : identity
        const query = a instanceof DocumentChunk ? a.vector : a
        for (const algorithm of ['cosine', 'innerProduct', 'l2Squared']) {
          if (a instanceof ByteVector && algorithm === 'l2Squared') continue // oracle/coherence#239
          const search = new SimilaritySearch(target, query, 2, { algorithm, bruteForce: true })
          const score = algorithm === 'l2Squared' ? 2 : 1
          assert.deepEqual(await cache.aggregate(search), [new QueryResult(0, 1, a), new QueryResult(score, 1n, b)])
        }
      })
    }

    it('filters documents, adds and removes an index and recovers from a dimension error', async () => {
      const search = new SimilaritySearch('vector', x, 2)
      assert.deepEqual(await cache.aggregate(search), [])
      await cache.setAll(new Map([[1, first], [1n, second]]))
      const filtered = new SimilaritySearch('vector', x, 2, { filter: Filters.equal('text', 'two'), bruteForce: true })
      assert.deepEqual(await cache.aggregate(filtered), [new QueryResult(1, 1n, second)])
      const expected = [new QueryResult(0, 1, first), new QueryResult(1, 1n, second)]
      const index = new BinaryQuantIndex('vector')
      await cache.addIndex(index)
      try {
        assert.deepEqual(await cache.aggregate(search), expected)
      } finally {
        await cache.removeIndex(index)
      }
      const wrongSize = new SimilaritySearch('vector', new FloatVector([1]), 1, { bruteForce: true })
      await assert.rejects(cache.aggregate(wrongSize), serverError)
      assert.deepEqual(await cache.aggregate(search), expected)
    })
  })
}
