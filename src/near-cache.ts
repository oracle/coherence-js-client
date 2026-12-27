/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { EventEmitter } from 'node:events'
import { event, InvalidationListener } from './events'
import { Filters } from './filters'
import type { KeyIdentity, KeySpace } from './key-identity'
import type { NamedCacheClient } from './named-cache-client'
import { NearLoader, NearStore } from './near-store'
import { PofKeyMap } from './pof-key-map'

/** All limits are independent, positive integers. */
export interface NearCacheOptions {
  /** Invalidate on insert, update, delete and expiry. */
  mode?: 'invalidate'
  /** Maximum resident entries. Defaults to 1,000. */
  maxEntries?: number
  /** Maximum resident key identity and value bytes. Defaults to 16 MiB. */
  maxBytes?: number
  /** Maximum distinct keys being fetched, including bulk reads. Defaults to 256. */
  maxInFlight?: number
  /** Local lifetime from insertion, independent of server expiry. Defaults to 60 seconds. */
  ttlMillis?: number
}

/** Frozen counters for one handle and its current resident footprint. */
export interface NearCacheStats {
  readonly hits: number
  readonly misses: number
  readonly bypasses: number
  readonly evictions: number
  readonly expirations: number
  readonly invalidations: number
  readonly residentEntries: number
  readonly residentBytes: number
}

/** A separately closable, eventually consistent read handle. Use the backing
 * map for writes, queries and reads that must go to the server. */
export interface NearCache<K, V> {
  readonly stats: NearCacheStats
  get (key: K): Promise<V | null>
  getOrDefault (key: K, defaultValue: V): Promise<V | null>
  getAll (keys: Iterable<K>): Promise<Map<K, V>>
  close (): Promise<void>
}

const { RESET, READY } = event.ListenerLifecycleEvent
const { DESTROYED, RELEASED, TRUNCATED } = event.MapLifecycleEvent

/** @internal Shared by the formats of one cache during one session lifetime.
 * The outgoing protobuf owns the exact keys. Never iterate caller input twice
 * or infer a different serializer's identity from those bytes. */
export class NearCacheGroup {
  private readonly stores = new Map<NearStore, KeySpace>()

  attach (store: NearStore, space: KeySpace): () => void {
    this.stores.set(store, space)
    return () => this.stores.delete(store)
  }

  invalidate (space: KeySpace, keys?: () => Uint8Array[]): void {
    if (!this.stores.size) return
    const ids = keys?.().map(key => space.wireIdentity(key))
    for (const [store, owner] of this.stores) {
      if (owner === space && ids?.length) {
        for (const id of ids) store.invalidate(id)
      } else {
        store.reset()
      }
    }
  }
}

/** @internal The cache owns the event stream. This handle owns one listener. */
export async function openNear<K, V> (cache: NamedCacheClient<K, V>, lifecycle: EventEmitter,
                                      group: NearCacheGroup, load: NearLoader, options: NearCacheOptions = {}): Promise<NearCache<K, V>> {
  if (!cache.active) throw new Error('Cache is inactive')
  if (options.mode !== undefined && options.mode !== 'invalidate') throw new TypeError('Unsupported near cache mode')
  const store = new NearStore(options, load)
  const detach = group.attach(store, cache.keySpace)
  const listener = new InvalidationListener<K, V>()
  const selector = Filters.always()
  let cleanup: Promise<void> | undefined

  function check (): void {
    if (cleanup || !cache.active) throw new Error('Near cache closed')
  }

  function close (): Promise<void> {
    if (!cleanup) {
      detach()
      store.close()
      listener.removeAllListeners()
      lifecycle.off(TRUNCATED, truncate)
      lifecycle.off(RELEASED, retire)
      lifecycle.off(DESTROYED, retire)
      cleanup = cache.detachView(listener, [selector], 5000)
    }
    return cleanup
  }

  const truncate = () => store.reset()
  const retire = () => { void close() }
  lifecycle.prependListener(TRUNCATED, truncate)
  lifecycle.prependListener(RELEASED, retire)
  lifecycle.prependListener(DESTROYED, retire)
  const invalidate = (change: event.MapEvent<K, V>) => {
    try {
      store.invalidate(change.keyIdentity(cache.keySpace))
    } catch {
      // An unrecognizable event key must never leave a possibly stale hit.
      store.reset()
    }
  }
  for (const type of Object.values(event.MapEventType)) listener.on(type, invalidate)
  let suspended = false
  listener.on(RESET, () => {
    suspended = true
    store.enabled = false
    store.reset()
  })
  listener.on(READY, () => {
    suspended = false
    store.enabled = true
  })
  try {
    await cache.addMapListener(listener, selector, true)
    check()
    // A RESET can follow the ACK before this continuation runs.
    store.enabled = !suspended
  } catch (error) {
    await close()
    throw error
  }

  function identity (key: K): KeyIdentity | undefined {
    try {
      return cache.keySpace.fromKey(key)
    } catch (error) {
      if (cache.getSerializer().format !== 'json') throw error
      return undefined
    }
  }

  function decode (bytes: Buffer): V {
    return cache.getSerializer().deserialize(Buffer.from(bytes))
  }

  async function getOrDefault (key: K, fallback: V | null): Promise<V | null> {
    check()
    const id = identity(key)
    if (!id) {
      store.bypass(1)
      return cache.getOrDefault(key, fallback)
    }
    const bytes = (await store.read(new Set([id]), false)).get(id)
    return bytes ? decode(bytes) : fallback
  }

  async function getAll (keys: Iterable<K>): Promise<Map<K, V>> {
    check()
    const ids = new Set<KeyIdentity>()
    const bypass: K[] = []
    for (const key of keys) {
      const id = identity(key)
      if (id) ids.add(id)
      else bypass.push(key)
    }
    store.bypass(bypass.length)
    const [rows, result] = await Promise.all([
      store.read(ids, true),
      bypass.length ? cache.getAll(bypass) : new PofKeyMap<K, V>(cache.keySpace)
    ])
    for (const [id, bytes] of rows) result.set(cache.keySpace.decode<K>(id), decode(bytes))
    return result
  }

  return Object.freeze({
    get stats () { return store.stats },
    get: (key: K) => getOrDefault(key, null),
    getOrDefault, getAll, close
  })
}
