/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { addAbortListener, type EventEmitter } from 'node:events'
import { event, InvalidationListener } from './events'
import { Filters } from './filters'
import type { KeyIdentity, KeySpace } from './key-identity'
import type { NamedCacheClient } from './named-cache-client'
import { NearLoader, NearStore } from './near-store'
import { PofKeyMap } from './pof-key-map'

/** All limits are independent, positive integers. */
export interface NearCacheOptions {
  /** Cancel opening or close this reader without releasing the cache. */
  signal?: AbortSignal
  /** Invalidate on insert, update, delete and expiry. */
  mode?: 'invalidate' | 'present' | 'auto'
  /** Maximum resident entries. Defaults to 1,000. */
  maxEntries?: number
  /** Maximum key and value bytes. Encoded handles count both wire frames. Defaults to 16 MiB. */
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
  /** True as soon as this reader retires, even while cleanup is pending. */
  readonly closed: boolean
  get (key: K): Promise<V | null>
  getOrDefault (key: K, defaultValue: V): Promise<V | null>
  getAll (keys: Iterable<K>): Promise<Map<K, V>>
  close (): Promise<void>
}

const { RESET, READY } = event.ListenerLifecycleEvent
const { DESTROYED, RELEASED, TRUNCATED } = event.MapLifecycleEvent

const MAX_PENDING_KEYS = 256

type InvalidationTarget = Pick<NearStore<unknown>, 'invalidate' | 'reset'>

/** @internal Shared by the formats of one cache during one session lifetime.
 * The outgoing protobuf owns the exact keys. Never iterate caller input twice
 * or infer a different serializer's identity from those bytes. */
export class NearCacheGroup {
  private readonly stores = new Map<InvalidationTarget, KeySpace>()
  private readonly pending = new Map<KeyIdentity, number>()
  private owner?: KeySpace
  private broad = 0

  attach (store: InvalidationTarget, space: KeySpace): () => void {
    this.stores.set(store, space)
    return () => this.stores.delete(store)
  }

  blocked (space: KeySpace, id: KeyIdentity): boolean {
    return this.broad > 0 || (this.owner !== undefined && (this.owner !== space || this.pending.has(id)))
  }

  /** Keep reservations across reader creation and overlapping writes. Bound
   * the table even when callers submit arbitrarily large batches. */
  begin (space: KeySpace, keys?: () => Uint8Array[]): () => void {
    // Avoid materializing keys for applications without near readers. A
    // reader joining mid-write bypasses until the outcome is known.
    const bytes = this.stores.size && (!this.owner || this.owner === space) ? keys?.() : undefined
    if (!bytes?.length || this.pending.size + bytes.length > MAX_PENDING_KEYS) {
      this.broad++
      this.invalidate(space)
      return () => {
        this.invalidate(space)
        this.broad--
      }
    }
    const ids = new Set(bytes.map(key => space.wireIdentity(key)))
    this.owner = space
    for (const id of ids) this.pending.set(id, (this.pending.get(id) ?? 0) + 1)
    this.invalidate(space, ids)
    return () => {
      this.invalidate(space, ids)
      for (const id of ids) {
        const remaining = this.pending.get(id)! - 1
        if (remaining) this.pending.set(id, remaining)
        else this.pending.delete(id)
      }
      if (!this.pending.size) this.owner = undefined
    }
  }

  private invalidate (space: KeySpace, ids?: Set<KeyIdentity>): void {
    for (const [store, owner] of this.stores) {
      if (owner === space && ids) {
        for (const id of ids) store.invalidate(id)
      } else {
        store.reset()
      }
    }
  }
}

/** @internal The cache owns the event stream. This handle owns one listener. */
export async function openNear<K, V, T> (
  cache: NamedCacheClient<K, V>, lifecycle: EventEmitter, group: NearCacheGroup,
  load: NearLoader<T>, options: NearCacheOptions = {}, bypass?: Pick<NamedCacheClient<K, T>, 'getAll' | 'getOrDefault'>
): Promise<NearCache<K, T>> {
  const signal = options.signal
  signal?.throwIfAborted()
  if (!cache.active) throw new Error('Cache is inactive')
  const present = options.mode === 'present' || options.mode === 'auto'
  if (!present && options.mode !== undefined && options.mode !== 'invalidate') throw new TypeError('Unsupported near cache mode')
  const store = new NearStore(options, load, id => group.blocked(cache.keySpace, id),
    present ? (id, invalidate) => cache.watchNearKey(id, invalidate) : undefined)
  const detach = group.attach(store, cache.keySpace)
  const listener = new InvalidationListener<K, V>()
  const selector = Filters.always()
  let cleanup: Promise<void> | undefined
  let abort: ReturnType<typeof addAbortListener> | undefined

  function check (): void {
    if (cleanup || !cache.active) throw new Error('Near cache closed')
  }

  function close (): Promise<void> {
    if (!cleanup) {
      abort?.[Symbol.dispose]()
      detach()
      store.close()
      listener.removeAllListeners()
      lifecycle.off(TRUNCATED, truncate)
      lifecycle.off(RELEASED, retire)
      lifecycle.off(DESTROYED, retire)
      cleanup = present ? store.retired() : cache.detachView(listener, [selector], 5000)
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
    if (suspended) return
    suspended = true
    store.enabled = false
    store.reset()
  })
  listener.on(READY, () => {
    suspended = false
    store.enabled = true
  })
  try {
    if (!present) await cache.addMapListener(listener, selector, true, signal)
    signal?.throwIfAborted()
    check()
    if (signal) abort = addAbortListener(signal, retire)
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
      if (!bypass) throw error
      return undefined
    }
  }

  async function getOrDefault (key: K, fallback: T | null): Promise<T | null> {
    check()
    const id = identity(key)
    if (!id) {
      return store.bypass(1, () => bypass!.getOrDefault(key, fallback))
    }
    const value = (await store.read(new Set([id]), false)).get(id)
    return value ? value.read() : fallback
  }

  async function getAll (keys: Iterable<K>): Promise<Map<K, T>> {
    check()
    const ids = new Set<KeyIdentity>()
    const skipped: K[] = []
    for (const key of keys) {
      const id = identity(key)
      if (id) ids.add(id)
      else skipped.push(key)
    }
    const [rows, result] = await Promise.all([
      store.read(ids, true),
      skipped.length ? store.bypass(skipped.length, () => bypass!.getAll(skipped)) : new PofKeyMap<K, T>(cache.keySpace)
    ])
    for (const [id, value] of rows) result.set(cache.keySpace.decode<K>(id), value.read())
    return result
  }

  return Object.freeze({
    get stats () { return store.stats },
    get closed () { return !!cleanup || !cache.active },
    get: (key: K) => getOrDefault(key, null),
    getOrDefault, getAll, close
  })
}
