/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { EventEmitter } from 'node:events'
import { event, notify } from '../../events'
import type { MapEntry, NamedCache, NamedMap } from '../../named-cache-client'
import type { PofContext } from '../../pof-context'
import { PofFrame, type EncodedPofMap } from '../../pof-frame'
import { UnsupportedOperationError, type TransportOperation } from '../../transport'
import { filter } from '../../filters'
import type { processor } from '../../processors'
import type { util } from '../../util'
import { Requests } from './requests'
import { Queries, type QueryRow } from './query'
import { clear, contains, expiry, size } from './operations'
import type { CacheChannel } from './connection'

function unsupported (operation: TransportOperation) {
  return (): never => { throw new UnsupportedOperationError(operation) }
}
function reject (operation: TransportOperation) {
  return (): Promise<never> => Promise.reject(new UnsupportedOperationError(operation))
}

export interface ExtendEncodedMap<K> extends EncodedPofMap<K> {
  get (key: K, signal?: AbortSignal): Promise<PofFrame | null>
  getAll (keys: Iterable<K>, signal?: AbortSignal): Promise<Map<K, PofFrame>>
  setAll (entries: Map<K, PofFrame>, ttl?: number, signal?: AbortSignal): Promise<void>
  set (key: K, value: PofFrame, ttl?: number, signal?: AbortSignal): Promise<PofFrame | null>
}

export interface ExtendCache<K, V> extends NamedCache<K, V> {
  getAll (keys: Iterable<K>, signal?: AbortSignal): Promise<Map<K, V>>
  setAll (entries: Map<K, V>, ttl?: number, signal?: AbortSignal): Promise<void>
  setIfAbsent (key: K, value: V, ttl?: number, signal?: AbortSignal): Promise<V | null>
  replace (key: K, value: V, signal?: AbortSignal): Promise<V | null>
  replaceMapping (key: K, oldValue: V, newValue: V, signal?: AbortSignal): Promise<boolean>
  removeMapping (key: K, oldValue: V, signal?: AbortSignal): Promise<boolean>
  hasValue (value: V, signal?: AbortSignal): Promise<boolean>
  hasEntry (key: K, value: V, signal?: AbortSignal): Promise<boolean>
  clear (signal?: AbortSignal): Promise<void>
  destroy (signal?: AbortSignal): Promise<void>
  truncate (signal?: AbortSignal): Promise<void>
  invoke<R> (key: K, agent: processor.EntryProcessor<K, V, R>, signal?: AbortSignal): Promise<R | null>
  invokeAll<R> (agent: processor.EntryProcessor<K, V, R>, signal?: AbortSignal): Promise<Map<K, R>>
  invokeAll<R> (selection: Iterable<K> | filter.Filter, agent: processor.EntryProcessor<K, V, R>, signal?: AbortSignal): Promise<Map<K, R>>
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
                                    lifecycle: (type: event.MapLifecycleEvent) => void): Handle<K, V> {
  const events = new EventEmitter()
  let released = false
  let destroyed = false
  const active = () => !released && !destroyed
  const change = (type: event.MapLifecycleEvent) => {
    if (!active()) return
    released = type === event.MapLifecycleEvent.RELEASED
    destroyed = type === event.MapLifecycleEvent.DESTROYED
    lifecycle(type)
    notify(events, type, name, 'pof')
  }
  const retire = () => change(event.MapLifecycleEvent.RELEASED)
  channel.lifecycle = kind => {
    if (kind === 'closed') retire()
    else change(kind === 'truncate' ? event.MapLifecycleEvent.TRUNCATED : event.MapLifecycleEvent.DESTROYED)
  }
  const requests = new Requests<K, V>(channel, pof)
  const query = new Queries(requests, active)
  const entry = ({ key, value }: QueryRow<K, V>): MapEntry<K, V> => ({ key, value })
  const keyOf = (row: QueryRow<K, V>) => row.key
  const valueOf = (row: QueryRow<K, V>) => row.value
  const sameKey = (row: QueryRow<K, V>, k: K) => requests.space.fromKey(k) === requests.space.wireIdentity(row.bytes)
  const sameValue = (row: QueryRow<K, V>, v: V) => pof.serialize(row.value).equals(pof.serialize(v))
  const decode = (frame: PofFrame | null): V | null =>
    frame === null ? null : pof.deserialize(frame.toBuffer()) as V | null
  const put = async (key: K, value: () => PofFrame, ttl?: number, signal?: AbortSignal) => {
    return channel.put(key, value, signal, expiry(ttl))
  }
  const getOrDefault = async (key: K, fallback: V | null, signal?: AbortSignal) => {
    const frame = await channel.lookup(key, signal)
    return frame === undefined ? fallback : decode(frame)
  }
  const cache: ExtendCache<K, V> = {
    name,
    get active () { return active() },
    get released () { return released },
    get destroyed () { return destroyed },
    get: (key, signal) => getOrDefault(key, null, signal),
    getOrDefault,
    has: async (key, signal) => (await channel.lookup(key, signal)) !== undefined,
    set: async (key, value, ttl, signal) => decode(await put(key, () => new PofFrame(pof.serialize(value)), ttl, signal)),
    delete: async (key, signal) => decode(await channel.remove(key, signal)),
    encoded: () => ({
      get: async (key, signal) => (await channel.lookup(key, signal)) ?? null,
      set: (key, frame, ttl, signal) => put(key, () => frame, ttl, signal),
      getAll: (keys, signal) => requests.getAll(keys, frame => frame, signal),
      setAll: (map, ttl, signal) => requests.setAll(map, v => PofFrame.prototype.toBuffer.call(v), ttl, signal),
      near: reject('encoded.near')
    }),
    on (type, listener) {
      if (!Object.values(event.MapLifecycleEvent).includes(type)) throw new UnsupportedOperationError(type)
      events.on(type, listener)
    },
    async release (signal) {
      if (!active()) return
      await channel.release(signal)
      retire()
    },

    get ready () { return reject('ready')() },
    get size () { return requests.call(size) },
    get empty () { return requests.call(size).then(count => count === 0) },
    readBundler: unsupported('readBundler'),
    continuousAggregation: unsupported('continuousAggregation'),
    entryPager: unsupported('entryPager'),
    keyPager: unsupported('keyPager'),
    valuePager: unsupported('valuePager'),
    streamEntries: (f, opts) => query.stream(entry, f, opts),
    streamKeys: (f, opts) => query.stream(keyOf, f, opts, true),
    streamValues: (f, opts) => query.stream(valueOf, f, opts),
    getAll: (keys, signal) => requests.getAll(keys, frame => decode(frame) as V, signal),
    setAll: (map, ttl, signal) => requests.setAll(map, value => pof.serialize(value), ttl, signal),
    setIfAbsent: (key, value, ttl, signal) => requests.putIfAbsent(key, value, ttl, signal),
    removeMapping: (key, old, signal) => requests.mapping(key, old, [], signal),
    replace: (key, value, signal) => requests.replace(key, value, signal),
    replaceMapping: (key, old, value, signal) => requests.mapping(key, old, [value], signal),
    hasEntry: (key, value, signal) => requests.hasEntry(key, value, signal),
    async hasValue (value, signal) { return requests.call(contains(pof.serialize(value)), false, signal) },
    clear: signal => requests.call(clear(false), true, signal),
    truncate: signal => requests.call(clear(true), true, signal),
    destroy: signal => channel.destroy(signal),
    keys: (f?: filter.Filter) => query.collection(keyOf, sameKey, f, undefined, true),
    entries: (f?: filter.Filter, order?: util.Comparator) => query.collection(entry,
      (row, e) => sameKey(row, e.key) && sameValue(row, e.value), f, order),
    values: (f?: filter.Filter, order?: util.Comparator) => query.collection(valueOf, sameValue, f, order),
    async forEach (action: (v: V, k: K, map: NamedMap<K, V>) => void, source?: unknown, context?: unknown) {
      if (typeof action !== 'function') throw new TypeError('Expected an action')
      if (source && typeof (source as Iterable<K>)[Symbol.iterator] === 'function') {
        const map = await cache.getAll(source as Iterable<K>)
        for (const [k, v] of map) action.call(context, v, k, cache)
      } else {
        const predicate = source instanceof filter.Filter ? source : undefined
        for (const row of await query.read(predicate)) action.call(predicate ? context : source, row.value, row.key, cache)
      }
    },
    aggregate: (first: unknown, second?: unknown) => requests.aggregate(first, second) as Promise<any>,
    invoke: (key, agent, signal) => requests.invoke(key, agent, signal),
    invokeAll<R> (first: unknown, second?: unknown, signal?: AbortSignal) {
      return second instanceof AbortSignal ? requests.invokeAll<R>(first, undefined, second)
        : requests.invokeAll<R>(first, second, signal)
    },
    addIndex: (extractor, ordered, order) => requests.index(true, extractor, ordered, order),
    removeIndex: extractor => requests.index(false, extractor),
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
