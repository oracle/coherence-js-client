/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('assert').strict
const { EventEmitter } = require('events')
const { describe, it } = require('mocha')
const { BytesValue } = require('google-protobuf/google/protobuf/wrappers_pb')
const { Filters, util } = require('../lib')
const { NamedCacheClient } = require('../lib/named-cache-client')
const { KeySpace } = require('../lib/key-identity')
const { Entry, OptionalValue } = require('../lib/grpc/messages_pb')

describe('NamedCacheClient read outcomes', () => {
  const serializer = new util.JSONSerializer()
  const malformed = Buffer.from([21, 123]) // JSON prefix followed by an incomplete object

  // Drive the real callbacks without a channel or a timing-dependent server failure.
  function cacheWith (rpc) {
    return Object.assign(Object.create(NamedCacheClient.prototype), {
      serializer, keySpace: new KeySpace(serializer),
      requestFactory: new util.RequestFactory('reads', '', serializer),
      session: { options: {}, callOptions: () => ({}) },
      client: { waitForReady: (_, ready) => ready(), ...rpc }
    })
  }

  it('uses a default only for a successful response with present=false', async () => {
    let respond
    const cache = cacheWith({ get: (_req, _meta, _opts, cb) => { respond = cb } })
    const miss = cache.getOrDefault(0, 'default')
    respond(null, new OptionalValue())
    assert.equal(await miss, 'default')
    for (const value of [0, false, '', null]) {
      const hit = cache.getOrDefault(0, 'default')
      respond(null, new OptionalValue().setPresent(true).setValue(serializer.serialize(value)))
      assert.equal(await hit, value)
    }
    const empty = cache.getOrDefault(0, 'default')
    respond(null, new OptionalValue().setPresent(true))
    assert.equal(await empty, null)
  })

  it('rejects RPC errors, missing replies and failed decoding instead of reporting a miss', async () => {
    let respond
    const cache = cacheWith({ get: (_req, _meta, _opts, cb) => { respond = cb } })
    const failure = new Error('read failed')
    const read = cache.get(0)
    respond(failure)
    await assert.rejects(read, failure)
    const fallback = cache.getOrDefault(false, 'default')
    respond(failure, new OptionalValue())
    await assert.rejects(fallback, failure)
    const missing = cache.getOrDefault('', 'default')
    respond(null)
    await assert.rejects(missing, /response/i)
    const invalid = cache.getOrDefault('', 'default')
    respond(null, new OptionalValue().setPresent(true).setValue(malformed))
    await assert.rejects(invalid, SyntaxError)
  })

  it('does not start a read after the channel fails to become ready', async () => {
    const failure = new Error('not ready')
    let started = false
    const cache = cacheWith({
      waitForReady: (_, ready) => ready(failure),
      get: () => { started = true },
      getAll: () => { started = true },
      keySet: () => { started = true }
    })
    await assert.rejects(cache.getOrDefault(0, 1), failure)
    await assert.rejects(cache.getAll([0]), failure)
    await assert.rejects(cache.keys(Filters.always()), failure)
    assert.equal(started, false)
  })

  it('keeps null mappings distinct from missing entries in bulk and filtered results', async () => {
    const entries = new EventEmitter()
    const values = new EventEmitter()
    const cache = cacheWith({ getAll: () => entries, values: () => values })
    const result = cache.getAll([0, false, 'missing'])
    entries.emit('data', new Entry().setKey(serializer.serialize(0)).setValue(serializer.serialize(null)))
    entries.emit('data', new Entry().setKey(serializer.serialize(false)))
    entries.emit('end')
    const map = await result
    assert.equal(map.get(0), null)
    assert.equal(map.get(false), null)
    assert.equal(map.has('missing'), false)

    const filtered = cache.values(Filters.always())
    values.emit('data', new BytesValue().setValue(serializer.serialize(null)))
    values.emit('end')
    assert.deepEqual([...(await filtered)], [null])
  })

  it('rejects failed bulk reads even after a valid entry', async () => {
    const stream = new EventEmitter()
    const cache = cacheWith({ getAll: () => stream })
    const result = cache.getAll([0, false])
    stream.emit('data', new Entry().setKey(serializer.serialize(0)).setValue(serializer.serialize(false)))
    const failure = new Error('stream interrupted')
    stream.emit('error', failure)
    stream.emit('end')
    await assert.rejects(result, failure)
  })

  it('decodes filtered entries before completing and reuses the decoded fields', async () => {
    const stream = new EventEmitter()
    const cache = cacheWith({ entrySet: () => stream })
    let reads = 0
    cache.serializer = {
      deserialize (data) {
        reads++
        return serializer.deserialize(data)
      }
    }
    const result = cache.entries(Filters.always())
    for (const [key, value] of [[false, 0], [0, ''], ['', null]]) {
      stream.emit('data', new Entry().setKey(serializer.serialize(key)).setValue(serializer.serialize(value)))
    }
    stream.emit('end')
    const entries = await result
    assert.equal(reads, 6)
    const values = new Map([...entries].map(e => [e.key, e.value]))
    assert.equal(values.get(false), 0)
    assert.equal(values.get(0), '')
    assert.equal(values.get(''), null)
    assert.equal(reads, 6)
  })

  for (const [method, rpc] of [['getAll', 'getAll'], ['entries', 'entrySet'], ['keys', 'keySet'], ['values', 'values']]) {
    it('rejects and cancels invalid ' + rpc + ' results', async () => {
      const valid = serializer.serialize(false)
      const isEntry = method === 'entries' || method === 'getAll'
      const cases = isEntry ? [
        [new Entry().setKey(valid).setValue(malformed), SyntaxError],
        [new Entry().setKey(malformed).setValue(valid), SyntaxError],
        [new Entry().setValue(valid), /Missing key/]
      ] : [[new BytesValue().setValue(malformed), SyntaxError]]
      for (const [row, expected] of cases) {
        const stream = new EventEmitter()
        let cancelled = false
        stream.cancel = () => { cancelled = true }
        const cache = cacheWith({ [rpc]: () => stream })
        const result = cache[method](method === 'getAll' ? [0, false] : Filters.always())
        if (isEntry) {
          stream.emit('data', new Entry().setKey(serializer.serialize(0)).setValue(valid))
        }
        stream.emit('data', row)
        stream.emit('end')
        await assert.rejects(result, expected)
        assert.equal(cancelled, true)
      }
    })
  }
})
