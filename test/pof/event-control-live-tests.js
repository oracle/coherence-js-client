/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Wire check for MapEventFilter. Public listener recovery is tracked separately in #204.
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { describe, it, beforeEach, afterEach } = require('mocha')
const { Session, Filters, Extractors } = require('../../lib')
const readManifest = require('./manifest')

const { masks, events } = readManifest(readFileSync(process.env.S1_MANIFEST)).view
const predicate = Filters.greater(Extractors.identity(), 10)

// An independent v0 stream with one outstanding operation. No client-side predicate
// evaluation or event replay. Fail if the next message is not the expected ACK/event.
async function listen (cache, actions, run) {
  const factory = cache.getRequestFactory()
  const stream = cache.client.events({ deadline: Date.now() + 10000 })
  const messages = stream[Symbol.asyncIterator]()
  const ids = {}
  async function next () {
    const { done, value } = await messages.next()
    assert.equal(done, false)
    assert.equal(value.hasError(), false, JSON.stringify(value.toObject()))
    return value
  }
  async function subscribe (request) {
    stream.write(request)
    assert.equal((await next()).getSubscribed()?.getUid(), request.getUid())
  }
  async function expect (key, action, oldValue, newValue) {
    const event = (await next()).getEvent()
    assert.ok(event)
    assert.deepEqual(event.getFilteridsList(), [ids[action]])
    assert.equal(factory.serializer.deserialize(event.getKey_asU8()), key)
    assert.equal(event.getId(), oldValue === null ? 1 : newValue === null ? 3 : 2)
    if (action === 'upsert') {
      assert.equal(factory.serializer.deserialize(event.getNewvalue_asU8()), newValue)
      if (oldValue !== null) assert.equal(factory.serializer.deserialize(event.getOldvalue_asU8()), oldValue)
    } else if (actions.length === 1) {
      assert.equal(event.getOldvalue_asU8().length, 0)
      assert.equal(event.getNewvalue_asU8().length, 0)
    }
  }
  try {
    await subscribe(factory.mapEventSubscribe())
    for (const action of actions) {
      const request = factory.mapListenerRequest(true, Filters.event(predicate, masks[action]), action === 'remove')
      ids[action] = request.getFilterid()
      await subscribe(request)
    }
    await run(expect)
  } finally {
    stream.cancel()
  }
}

for (const storage of ['pof', 'java']) {
  describe('POF v0 event controls with ' + storage + ' storage', function () {
    this.timeout(15000)
    let subscriber, writer, cache, source
    beforeEach(() => {
      const name = storage + '-js-events-' + randomUUID()
      subscriber = new Session({ format: 'pof' })
      writer = new Session({ format: 'pof' })
      cache = subscriber.getCache(name)
      source = writer.getCache(name)
    })
    afterEach(async () => { await Promise.all([subscriber.close(), writer.close()]) })

    it('checks all eight S3 transitions using the lite removal and full upsert masks', async () => {
      await listen(cache, ['remove', 'upsert'], async expect => {
        for (const { old: before, new: after, action } of events) {
          if (before !== null) {
            await source.set('k', before)
            if (before > 10) await expect('k', 'upsert', null, before)
          }
          if (after === null) await source.delete('k')
          else await source.set('k', after)
          if (action !== 'ignore') await expect('k', action, before, after)
          // Same-key marker bounds the ignored cases without a timing assumption.
          await source.set('k', 31)
          await expect('k', 'upsert', after, 31)
          await source.delete('k')
          await expect('k', 'remove', 31, null)
        }
      })
    })

    it('receives just the key for a standalone lite removal filter', async () => {
      await listen(cache, ['remove'], async expect => {
        await source.set('k', 11)
        await source.set('k', 8)
        await expect('k', 'remove', 11, 8)
      })
    })
  })
}
