/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { EventEmitter, on, once } = require('node:events')
const { describe, it } = require('mocha')
const { event, Extractors, Filters, Session } = require('../../lib')

function listen (events, label) {
  const listener = new event.MapListener()
  for (const type of Object.values(event.MapEventType)) {
    listener.on(type, change => events.emit('row', label, type, change))
  }
  return listener
}

// The two wire events can arrive in either order. Never sort or coalesce callbacks.
async function expectRows (rows, cache, type, before, after, projected = true) {
  const pending = new Set(['key', 'ordinary'])
  if (projected) pending.add('length')
  while (pending.size) {
    const { value: [label, operation, change] } = await rows.next()
    assert.ok(pending.delete(label), 'Unexpected or duplicate ' + label)
    assert.equal(operation, type)
    assert.equal(change.name, cache.name)
    assert.equal(change.key, 'k')
    assert.equal(change.priming, false)
    assert.equal(change.synthetic, false)
    assert.equal(change.expired, cache.session.options.cacheProtocol === 'v1' ? false : undefined)
    if (label === 'length') {
      assert.equal(change.oldValue, before?.length ?? null)
      assert.equal(change.newValue, after?.length ?? null)
    } else {
      assert.equal(change.transformed, false)
      assert.equal(change.oldValue, before)
      assert.equal(change.newValue, after)
    }
  }
}

async function exercise (cache, source) {
  const events = new EventEmitter()
  const signal = AbortSignal.timeout(20000)
  const rows = on(events, 'row', { signal })
  const key = listen(events, 'key')
  const ordinary = listen(events, 'ordinary')
  const near = await cache.near()
  try {
    await cache.addMapListener(key, 'k')
    await cache.addMapListener(ordinary)
    const lengths = await cache.listenProjected(null, Extractors.extract('length()'),
      change => events.emit('row', 'length', change.type, change))
    await source.set('k', 'hello')
    await expectRows(rows, cache, 'insert', null, 'hello')
    assert.equal(await near.get('k'), 'hello')
    await source.set('k', 'world!!')
    await expectRows(rows, cache, 'update', 'hello', 'world!!')
    assert.equal(near.stats.residentEntries, 0)
    assert.equal(await near.get('k'), 'world!!')

    const ready = once(key, event.ListenerLifecycleEvent.READY, { signal })
    const stream = await cache.mapEventsHandler.ensureStream()
    stream.cancel()
    await ready
    assert.notEqual(await cache.mapEventsHandler.ensureStream(), stream)
    await source.set('k', 'two')
    await expectRows(rows, cache, 'update', 'world!!', 'two')
    await source.delete('k')
    await expectRows(rows, cache, 'delete', 'two', null)
    await lengths.close()
    await lengths.close()
    await source.set('k', 'after')
    await expectRows(rows, cache, 'insert', null, 'after', false)

    const selected = await cache.listenProjected(Filters.equal(Extractors.identity(), 'last'), Extractors.extract('length()'),
      change => events.emit('row', 'length', change.type, change))
    await source.set('k', 'skipped')
    await expectRows(rows, cache, 'update', 'after', 'skipped', false)
    await source.set('k', 'last')
    await expectRows(rows, cache, 'update', 'skipped', 'last')
    await selected.close()
    await cache.removeMapListener(ordinary)
    await cache.removeMapListener(key, 'k')
  } finally {
    await rows.return()
    await near.close()
  }
}

describe('Server-projected events', function () {
  this.timeout(30000)
  for (const format of ['json', 'pof']) {
    for (const storage of ['pof', 'java']) {
      for (const cacheProtocol of ['v0', 'v1']) {
        it('isolates and restores ' + cacheProtocol + ' projections on ' + format + ' to ' + storage, async () => {
          const reader = new Session({ format, cacheProtocol })
          const writer = new Session({ format })
          const name = storage + '-projection-' + randomUUID()
          try {
            const source = writer.getCache(name)
            await exercise(reader.getCache(name), source)
            await source.destroy()
          } finally {
            await Promise.all([reader.close(), writer.close()])
          }
        })
      }
    }
  }
})
