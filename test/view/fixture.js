/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { event, util } = require('../../lib')
const { KeySpace } = require('../../lib/key-identity')
const { NamedCacheClient } = require('../../lib/named-cache-client')
const { MapEventResponse } = require('../../lib/grpc/messages_pb')

const json = new util.JSONSerializer()

function fixture (serializer = json) {
  const selectors = []
  const queries = []
  const cache = Object.assign(Object.create(NamedCacheClient.prototype), {
    internalEmitter: new EventEmitter(),
    keySpace: new KeySpace(serializer),
    serializer,
    async addMapListener (listener, selector) {
      selectors.push(selector)
      this.listener = listener
    },
    async detachView (listener) {
      assert.equal(listener, this.listener)
      this.listener = undefined
    },
    async * streamViewEntries (query, signal) {
      queries.push(query)
      yield * this.read(queries.length, signal)
    },
    read: () => []
  })
  const row = (key, value) => ({ identity: cache.keySpace.fromKey(key), value, valueBytes: serializer.serialize(value) })
  const notify = bytes => {
    const change = new MapEventResponse().setId(2).setKey(bytes).setNewvalue(Buffer.of(21, 123))
    cache.listener.emit('update', new event.MapEvent(cache, change, serializer))
  }
  const dirty = key => notify(serializer.serialize(key))
  return { cache, selectors, queries, row, dirty, notify }
}

module.exports = { fixture, json }
