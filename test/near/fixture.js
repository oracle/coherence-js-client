/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { EventEmitter } = require('node:events')
const { event, util } = require('../../lib')
const { NearCacheGroup } = require('../../lib/near-cache')
const { KeySpace } = require('../../lib/key-identity')
const { NamedCacheClient } = require('../../lib/named-cache-client')
const { Entry, MapEventResponse, OptionalValue } = require('../../lib/grpc/messages_pb')

// Exercise the real request factory, unary callbacks and stream collector
// while controlling exactly when each reply, event and ACK arrives.
function fixture (serializer = new util.JSONSerializer()) {
  const single = []
  const bulk = []
  const listeners = new Set()
  const bytes = key => serializer.serialize(key)
  const row = (key, value) => new Entry().setKey(bytes(key)).setValue(bytes(value))
  const client = {
    waitForReady: (_, ready) => ready(),
    get (request, metadata, options, reply) {
      const key = serializer.deserialize(request.getKey_asU8())
      const raw = data => reply(null, new OptionalValue().setPresent(true).setValue(data))
      single.push({
        key, raw, reject: reply,
        found: value => raw(bytes(value)),
        missing: () => reply(null, new OptionalValue())
      })
    },
    getAll (request) {
      const keys = request.getKeyList_asU8().map(key => serializer.deserialize(key))
      const stream = new EventEmitter()
      stream.cancel = () => { stream.cancelled = true }
      bulk.push({
        keys, stream,
        raw: (key, value) => stream.emit('data', new Entry().setKey(bytes(key)).setValue(value)),
        data: (key, value) => stream.emit('data', row(key, value)),
        end: () => stream.emit('end')
      })
      return stream
    }
  }
  const cache = Object.assign(Object.create(NamedCacheClient.prototype), {
    internalEmitter: new EventEmitter(),
    cacheName: 'near', serializer, client, fronts: new NearCacheGroup(),
    requestFactory: new util.RequestFactory('near', '', serializer),
    keySpace: new KeySpace(serializer),
    session: { scope: '', options: {}, callOptions: () => ({}) },
    async addMapListener (listener, selector, lite) {
      listeners.add(listener)
      await this.ack?.(selector, lite)
    },
    async detachView (listener) {
      listeners.delete(listener)
    }
  })
  const signal = type => { for (const listener of listeners) listener.emit(type) }
  const change = (key, type = 'update', encoded = bytes(key)) => {
    const data = new MapEventResponse().setKey(encoded).setNewvalue(Buffer.of(21, 123))
    for (const listener of listeners) listener.emit(type, new event.MapEvent(cache, data, serializer))
  }
  return { cache, listeners, signal, change, single, bulk, bytes }
}

module.exports = { fixture }
