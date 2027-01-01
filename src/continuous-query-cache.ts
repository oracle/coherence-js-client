/*
 * Copyright (c) 2026, 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { extractor } from './extractors'
import { Processors } from './processors'
import { requireKeyPredicate, ServerExtraction } from './view-predicate'
import { filter, Filters } from './filters'
import type { LiveView } from './live-view'
import type { NamedCacheClient } from './named-cache-client'
import type { ViewChange, ViewChangeOptions, ViewKeyChange, ViewSubscription } from './view-changes'
import type { ViewIndex, ViewIndexOptions } from './view-index'

/** @internal Operations required from either cache transport. */
export type ViewOwner<K, V> = Pick<NamedCacheClient<K, V>,
  'invoke' | 'createView'>

/** Limits are positive integers. Each view has its own lifetime and budget. */
export interface ViewOptions {
  /** Maximum number of resident entries. Defaults to 100,000. */
  maxEntries?: number
  /** Working budget for encoded rows and pending keys. Defaults to 64 MiB. */
  maxBytes?: number
  /** Maximum distinct keys awaiting reconciliation. Defaults to 4,096. */
  maxDirtyKeys?: number
  /** Deadline for a synchronization or repair, in milliseconds. Defaults to 30,000. */
  timeoutMillis?: number
  /** Optional periodic full reload to correct silent drift. Disabled by default. */
  verifyIntervalMillis?: number
  /** Cancels creation or closes this view after creation. */
  signal?: AbortSignal
}

/** Synchronous local mapping of a matching source value, including stored nulls. */
export type ViewProjection<V, R> = (value: V | null) => Exclude<R, PromiseLike<unknown> | void> | null

export type ViewState = 'ready' | 'recovering' | 'closed' | 'failed'

/** A point-in-time observation. Staged results never count as resident. */
export interface ViewMetrics {
  readonly state: ViewState
  readonly residentEntries: number
  /** Sum of ASCII key identity lengths and any retained value bytes. */
  readonly residentBytes: number
  /** Distinct queued and in-flight keys, including during synchronization. */
  readonly pendingKeys: number
  /** Completed synchronizations after the initial load. */
  readonly resyncCount: number
  /** Latest reset or terminal failure, retained after successful recovery. */
  readonly lastCause: string | undefined
}

export type ViewEvent = 'state' | 'reset'
export type ViewListener = (metrics: ViewMetrics) => void

/** Local membership reads throw during recovery and after termination. */
export interface ViewMembership<K> {
  readonly state: ViewState
  readonly ready: boolean
  readonly metrics: ViewMetrics
  readonly size: number
  has (key: K): boolean
  /** Wait for a complete image. This does not flush pending events. */
  whenReady (): Promise<void>
  /** Observe state changes or the withdrawal of an image for recovery. */
  on (type: ViewEvent, listener: ViewListener): this
  once (type: ViewEvent, listener: ViewListener): this
  off (type: ViewEvent, listener: ViewListener): this
  removeListener (type: ViewEvent, listener: ViewListener): this
  /** Stop this view and await listener cleanup. Safe to call repeatedly. */
  close (): Promise<void>
}

/** A local read-only set. Iteration returns detached keys and never loads values. */
export interface ContinuousKeySet<K> extends ViewMembership<K>, AsyncIterable<K> {
  /** Replay the current keys and observe subsequent membership changes locally. */
  changes (options?: ViewChangeOptions): ViewSubscription<ViewKeyChange<K>>
  /** Iterate one local image. A reset or close invalidates outstanding iterators. */
  keys (): AsyncIterableIterator<K>
  /** Select detached keys from a single local image. */
  select (match?: (key: K) => boolean): readonly K[]
}

/**
 * A local, read-only, eventually consistent view. Keys and values returned
 * to callers are detached. A present null is distinct from an absent key.
 */
export interface ContinuousQueryCache<K, V> extends ViewMembership<K>, AsyncIterable<readonly [K, V | null]> {
  /** Replay the current image and observe committed local results. Changes can coalesce. */
  changes (options?: ViewChangeOptions): ViewSubscription<ViewChange<K, V>>
  get (key: K): V | null | undefined
  /** Filter a committed local image synchronously, without a server request. */
  select (match?: (key: K, value: V | null) => boolean): ReadonlyArray<readonly [K, V | null]>
  /** Iterate one local image. A reset or close invalidates outstanding iterators. */
  entries (): AsyncIterableIterator<readonly [K, V | null]>
}

export interface WritableView<K, V> extends ContinuousQueryCache<K, V> {
  /** True if the server accepted this key. Local reads change asynchronously. */
  set (key: K, value: V): Promise<boolean>
  /** True if the key matched and a mapping was removed. */
  delete (key: K): Promise<boolean>
}

/** A continuous view retaining only projected results. */
export interface ProjectedView<K, R> extends ContinuousQueryCache<K, R> {
  /** Index the current generation locally. Rebuild explicitly after a reset. */
  index (options?: ViewIndexOptions): ViewIndex<K, R>
}

// Capture the generation at iterator creation, even if next() is called later.
async function * iterate<T> (rows: Iterable<T>): AsyncIterableIterator<T> {
  for await (const row of rows) yield row
}

/** @internal Keep the mutable cache, emitter and worker out of the public object. */
function membership<K, V, R> (live: LiveView<K, V, R>): ViewMembership<K> {
  const view: ViewMembership<K> = {
    get state () { return live.state },
    get ready () { return live.ready },
    get metrics () { return live.metrics },
    get size () { return live.current.size },
    has: key => live.current.has(key),
    whenReady: () => live.whenReady(),
    on (type, listener) {
      live.events.on(type, listener)
      return view
    },
    once (type, listener) {
      live.events.once(type, listener)
      return view
    },
    off (type, listener) {
      live.events.off(type, listener)
      return view
    },
    removeListener: (type, listener) => view.off(type, listener),
    close: () => live.close()
  }
  return view
}

async function ready<K, V, R, T> (live: LiveView<K, V, R>, view: T): Promise<T> {
  try {
    while (!live.ready) await live.whenReady()
    return Object.freeze(view)
  } catch (error) {
    await live.close()
    throw error
  }
}

/** @internal */
export async function openView<K, V> (cache: ViewOwner<K, V>, predicate: filter.Filter,
                                      options?: ViewOptions): Promise<ContinuousQueryCache<K, V>> {
  const live = cache.createView(predicate, options)
  return ready(live, valueView(live))
}

/** @internal */
export async function openProjectedView<K, V, R> (
  cache: ViewOwner<K, V>, predicate: filter.Filter, project: ViewProjection<V, R>, options?: ViewOptions
): Promise<ProjectedView<K, R>> {
  if (typeof project !== 'function') throw new TypeError('Expected a view projection function')
  const live = cache.createView<R>(predicate, options, project)
  return indexed(live)
}

export async function openExtractedView<K, V, R> (
  cache: ViewOwner<K, V>, predicate: filter.Filter, property: extractor.ValueExtractor, options?: ViewOptions
): Promise<ProjectedView<K, R>> {
  return indexed(cache.createView<R>(predicate, options, new ServerExtraction(property)))
}

function indexed<K, V, R> (live: LiveView<K, V, R>): Promise<ProjectedView<K, R>> {
  return ready(live, Object.assign(valueView(live), {
    index: ({ maxBytes }: ViewIndexOptions = {}) => live.observers.index<K, R>(live.current.residentBytes, maxBytes)
  }))
}

function valueView<K, V, R> (live: LiveView<K, V, R>): ContinuousQueryCache<K, R> {
  const entries = () => iterate<readonly [K, R | null]>(live.entries())
  return Object.assign(membership(live), {
    changes: (options?: ViewChangeOptions) => live.observers.changes<K, R>(options),
    select: (match?: (key: K, value: R | null) => boolean) =>
      select(live.entries(), ([key, value]) => !match || match(key, value)),
    get: (key: K) => live.current.get(key), entries, [Symbol.asyncIterator]: entries
  })
}

/** @internal */
export async function openKeyView<K, V> (cache: ViewOwner<K, V>, predicate: filter.Filter,
                                         options?: ViewOptions): Promise<ContinuousKeySet<K>> {
  const live = cache.createView(predicate, options, 'keys')
  const keys = () => iterate(live.current.keys())
  return ready(live, Object.assign(membership(live), {
    changes: (options?: ViewChangeOptions) => live.observers.keyChanges<K>(options),
    select: (match?: (key: K) => boolean) => select(live.current.keys(), match),
    keys, [Symbol.asyncIterator]: keys
  }))
}

// Iterate to completion even when the last predicate returns false. The
// generation iterator checks for a reentrant reset after the last yield.
function select<T> (rows: Iterable<T>, match?: (item: T) => boolean): readonly T[] {
  const result = []
  for (const row of rows) {
    const keep = match ? match(row) : true
    if (typeof keep !== 'boolean') {
      void Promise.resolve(keep).catch(() => undefined)
      throw new TypeError('Expected a synchronous boolean selection')
    }
    if (keep) result.push(row)
  }
  return Object.freeze(result)
}

export async function openWritableView<K, V> (cache: ViewOwner<K, V>, predicate: filter.Filter,
                                              options?: ViewOptions): Promise<WritableView<K, V>> {
  requireKeyPredicate(predicate)
  const live = cache.createView(predicate, options)

  async function write (key: K, remove: boolean, value?: V): Promise<boolean> {
    const generation = live.current
    const guard = remove ? Filters.present().and(live.predicate) : live.predicate
    const update = remove ? Processors.conditionalRemove<K, V>(guard, false)
      : Processors.conditionalPut<K, V>(guard, value!, false)
    // Capture the decision and mutate under the same entry lock. A successful
    // conditional processor alone returns null, indistinguishable from a miss.
    const processor = Processors.nop<K, V>().when(guard).andThen(update)
    try {
      const result = await cache.invoke(key, processor)
      if (!Array.isArray(result) || result.length !== 2 || result[1] !== null ||
          (result[0] !== null && result[0] !== true)) throw new Error('Invalid guarded write decision')
      return result[0] === true
    } catch (error) {
      // The write may have committed. Reconcile without replaying it.
      generation.retire(error)
      throw error
    }
  }
  return ready(live, Object.assign(valueView(live), {
    set: (key: K, value: V) => write(key, false, value),
    delete: (key: K) => write(key, true)
  }))
}
