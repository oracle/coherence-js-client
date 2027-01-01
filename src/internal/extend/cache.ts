/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { EventEmitter } from 'node:events'
import { event, notify } from '../../events'
import type { NamedCache } from '../../named-cache-client'
import type { PofContext } from '../../pof-context'
import { PofFrame, type EncodedPofMap } from '../../pof-frame'
import { UnsupportedOperationError, type TransportOperation } from '../../transport'
import type { CacheChannel } from './connection'

function unsupported (operation: TransportOperation) {
  return (): never => { throw new UnsupportedOperationError(operation) }
}
function reject (operation: TransportOperation) {
  return (): Promise<never> => Promise.reject(new UnsupportedOperationError(operation))
}

export interface ExtendEncodedMap<K> extends EncodedPofMap<K> {
  get (key: K, signal?: AbortSignal): Promise<PofFrame | null>
  set (key: K, value: PofFrame, ttl?: number, signal?: AbortSignal): Promise<PofFrame | null>
}

export interface ExtendCache<K, V> extends NamedCache<K, V> {
  get (key: K, signal?: AbortSignal): Promise<V | null>
  getOrDefault (key: K, defaultValue: V, signal?: AbortSignal): Promise<V | null>
  has (key: K, signal?: AbortSignal): Promise<boolean>
  set (key: K, value: V, ttl?: number, signal?: AbortSignal): Promise<V | null>
  delete (key: K, signal?: AbortSignal): Promise<V | null>
  encoded (): ExtendEncodedMap<K>
  release (signal?: AbortSignal): Promise<void>
}

export interface Handle<K, V> {
  cache: ExtendCache<K, V>
  retire (): void
}

/** Implement the existing map surface explicitly. Never create gRPC stubs or
 * invoke a predicate, value encoder or callback for an unsupported operation. */
export function createCache<K, V> (name: string, channel: CacheChannel, pof: PofContext,
                                    forget: () => void): Handle<K, V> {
  const events = new EventEmitter()
  let released = false
  const retire = () => {
    if (released) return
    released = true
    forget()
    notify(events, event.MapLifecycleEvent.RELEASED, name, 'pof')
  }
  const decode = (frame: PofFrame | null): V | null =>
    frame === null ? null : pof.deserialize(frame.toBuffer()) as V | null
  const put = async (key: K, value: () => PofFrame, ttl?: number, signal?: AbortSignal) => {
    if (ttl !== undefined && ttl !== 0) throw new UnsupportedOperationError('setWithExpiry')
    return channel.put(key, value, signal)
  }
  const getOrDefault = async (key: K, fallback: V | null, signal?: AbortSignal) => {
    const frame = await channel.lookup(key, signal)
    return frame === undefined ? fallback : decode(frame)
  }
  const cache: ExtendCache<K, V> = {
    name,
    get active () { return !released },
    get released () { return released },
    destroyed: false,
    get: (key, signal) => getOrDefault(key, null, signal),
    getOrDefault,
    has: async (key, signal) => (await channel.lookup(key, signal)) !== undefined,
    set: async (key, value, ttl, signal) => decode(await put(key, () => new PofFrame(pof.serialize(value)), ttl, signal)),
    delete: async (key, signal) => decode(await channel.remove(key, signal)),
    encoded: () => ({
      get: async (key, signal) => (await channel.lookup(key, signal)) ?? null,
      set: (key, frame, ttl, signal) => put(key, () => frame, ttl, signal),
      getAll: reject('encoded.getAll'),
      setAll: reject('encoded.setAll'),
      near: reject('encoded.near')
    }),
    on (type, listener) {
      if (type !== event.MapLifecycleEvent.RELEASED) throw new UnsupportedOperationError(type)
      events.on(type, listener)
    },
    async release (signal) {
      if (released) return
      await channel.release(signal)
      retire()
    },

    get ready () { return reject('ready')() },
    get size () { return reject('size')() },
    get empty () { return reject('empty')() },
    readBundler: unsupported('readBundler'),
    continuousAggregation: unsupported('continuousAggregation'),
    entryPager: unsupported('entryPager'),
    keyPager: unsupported('keyPager'),
    valuePager: unsupported('valuePager'),
    streamEntries: unsupported('streamEntries'),
    streamKeys: unsupported('streamKeys'),
    streamValues: unsupported('streamValues'),
    getAll: reject('getAll'),
    setAll: reject('setAll'),
    setIfAbsent: reject('setIfAbsent'),
    removeMapping: reject('removeMapping'),
    replace: reject('replace'),
    replaceMapping: reject('replaceMapping'),
    hasEntry: reject('hasEntry'),
    hasValue: reject('hasValue'),
    clear: reject('clear'),
    truncate: reject('truncate'),
    destroy: reject('destroy'),
    keys: reject('keys'),
    values: reject('values'),
    entries: reject('entries'),
    forEach: reject('forEach'),
    aggregate: reject('aggregate'),
    invoke: reject('invoke'),
    invokeAll: reject('invokeAll'),
    addIndex: reject('addIndex'),
    removeIndex: reject('removeIndex'),
    addMapListener: reject('addMapListener'),
    removeMapListener: reject('removeMapListener'),
    listenProjected: reject('listenProjected'),
    near: reject('near'),
    view: reject('view'),
    keyView: reject('keyView'),
    projectedView: reject('projectedView'),
    extractedView: reject('extractedView'),
    writableView: reject('writableView')
  }
  return { cache: Object.freeze(cache), retire }
}
