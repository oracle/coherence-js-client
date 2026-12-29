/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { EventEmitter, on } = require('node:events')
const { Session, event, Filters, Extractors } = require('../../lib')

const scores = Filters.greater(Extractors.identity(), 10)

// Observe the actual view listener, including delivery on the provisional
// route. Queue events even when they precede completion of the writer's RPC.
async function run (format, storage, scenario, pofTypes = []) {
  const subscriber = new Session({ format, pofTypes })
  const writer = new Session({ format, pofTypes })
  const name = storage + '-view-' + randomUUID()
  const cache = subscriber.getCache(name)
  const source = writer.getCache(name)
  const events = new EventEmitter()
  const changes = on(events, 'change', { signal: AbortSignal.timeout(18000) })
  const add = cache.addMapListener.bind(cache)
  const masks = []
  cache.addMapListener = (listener, selector, lite, signal) => {
    masks.push([selector.mask, lite])
    if (lite) {
      for (const type of Object.values(event.MapEventType)) {
        listener.on(type, e => events.emit('change', e))
      }
    }
    return add(listener, selector, lite, signal)
  }
  async function expect (key, type, value) {
    const { value: [change] } = await changes.next()
    assert.equal(change.key, key)
    assert.equal(change.id, type)
    if (value !== undefined) assert.equal(change.newValue, value)
    return change
  }
  try {
    await cache.mapEventsHandler.ensureStream()
    await scenario({ cache, source, expect, masks })
    assert.equal(cache.mapEventsHandler.groups.size, 0)
    assert.equal(cache.mapEventsHandler.routes.size, 0)
    await cache.destroy()
  } finally {
    await changes.return()
    await Promise.all([subscriber.close(), writer.close()])
  }
}

async function fresh (cache, predicate) {
  return new Map([...await cache.entries(predicate)].map(row => [row.key, row.value]))
}

async function concurrent ({ cache, source, expect, masks }) {
  await source.setAll(new Map([['before', 16], ['a', 11], ['enter', 6], ['unaffected', 99]]))
  const stream = cache.mapEventsHandler.current
  const acknowledge = stream.acknowledge.bind(stream)
  const acks = new EventEmitter()
  const responses = on(acks, 'subscribe', { signal: AbortSignal.timeout(12000) })
  stream.acknowledge = response => {
    if (response.getSubscribed()) acks.emit('subscribe', response)
    else acknowledge(response)
  }

  const entries = cache.streamViewEntries.bind(cache)
  const queries = []
  cache.streamViewEntries = async function * (predicate, signal) {
    assert.deepEqual(masks, [[0x14, true], [0x29, false]])
    queries.push(predicate.keys)
    for await (const row of entries(predicate, signal)) {
      yield row
      if (row.key !== 'a') continue
      if (queries.length === 1) {
        await source.set('a', 12)
        await expect('a', 2, 12)
        await source.set('a', 13)
        await expect('a', 2, 13)
        await source.set('enter', 14)
        await expect('enter', 2, 14)
        await source.set('b', 8)
        await expect('b', 2)
      } else if (queries.length === 2) {
        await source.delete('a')
        await expect('a', 3)
        await source.set('a', 17)
        await expect('a', 1, 17)
      }
    }
  }

  const loading = cache.view(scores)
  // Hold each real ACK until a second session has delivered a change.
  const first = await responses.next()
  const id = stream.pending.request.getFilterid()
  assert.deepEqual(masks, [[0x14, true]])
  await source.delete('before')
  await expect('before', 3)
  assert.equal(queries.length, 0)
  acknowledge(first.value[0])
  const second = await responses.next()
  assert.notEqual(stream.pending.request.getFilterid(), id)
  await source.set('b', 12)
  await expect('b', 1, 12)
  assert.equal(queries.length, 0)
  acknowledge(second.value[0])
  stream.acknowledge = acknowledge
  await responses.return()

  const view = await loading
  try {
    assert.deepEqual(queries, [undefined, new Set(['before', 'b', 'a', 'enter']), new Set(['a'])])
    const result = new Map(await Array.fromAsync(view))
    assert.deepEqual(result, new Map([['a', 17], ['enter', 14], ['unaffected', 99]]))
    assert.deepEqual(result, await fresh(cache, scores))
  } finally {
    await view.close()
  }
}

module.exports = { run, concurrent, scores, fresh }
