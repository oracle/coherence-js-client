/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { filter } from './filters'
import type { LiveView } from './live-view'
import type { NamedCacheClient } from './named-cache-client'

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

export type ViewState = 'ready' | 'recovering' | 'closed' | 'failed'

/** A point-in-time observation. Staged results never count as resident. */
export interface ViewMetrics {
  readonly state: ViewState
  readonly residentEntries: number
  /** Sum of ASCII key identity lengths and encoded value lengths. */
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

/**
 * A local, read-only, eventually consistent view. Reads throw during recovery
 * and after termination. Keys and values returned to callers are detached.
 * A present null is distinct from an absent key.
 */
export interface ContinuousQueryCache<K, V> extends AsyncIterable<readonly [K, V | null]> {
  readonly state: ViewState
  readonly ready: boolean
  readonly metrics: ViewMetrics
  readonly size: number
  has (key: K): boolean
  get (key: K): V | null | undefined
  /** Iterate one local image. A reset or close invalidates outstanding iterators. */
  entries (): AsyncIterableIterator<readonly [K, V | null]>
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

// Capture the generation at entries() time, even if next() is called later.
async function * iterate<K, V> (rows: Iterable<[K, V]>): AsyncIterableIterator<readonly [K, V]> {
  for await (const row of rows) yield row
}

/** @internal Keep the mutable cache, emitter and worker out of the public object. */
function readOnly<K, V> (live: LiveView<K, V>): ContinuousQueryCache<K, V> {
  const view: ContinuousQueryCache<K, V> = {
    get state () { return live.state },
    get ready () { return live.ready },
    get metrics () { return live.metrics },
    get size () { return live.current.size },
    has: key => live.current.has(key),
    get: key => live.current.get(key),
    entries: () => iterate(live.entries()),
    [Symbol.asyncIterator]: () => view.entries(),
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
  return Object.freeze(view)
}

/** @internal */
export async function openView<K, V> (cache: NamedCacheClient<K, V>, predicate: filter.Filter,
                                      options?: ViewOptions): Promise<ContinuousQueryCache<K, V>> {
  const live = cache.createView(predicate, options)
  try {
    while (!live.ready) await live.whenReady()
    return readOnly(live)
  } catch (error) {
    await live.close()
    throw error
  }
}
