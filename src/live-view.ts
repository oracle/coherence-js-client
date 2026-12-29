/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { addAbortListener, EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import type { ViewMetrics, ViewOptions, ViewState } from './continuous-query-cache'
import { event, notify } from './events'
import type { filter } from './filters'
import type { NamedCacheClient } from './named-cache-client'
import type { util } from './util'
import {
  defaultViewBytes, defaultViewEntries, limit, ViewCapacityError, ViewGeneration,
  ViewInvalidation, type ViewMode, ViewOverloadError, ViewProjectionError
} from './view-generation'
import { ViewPredicate } from './view-predicate'
import { ViewObservers } from './view-changes'

const { DESTROYED, RELEASED } = event.MapLifecycleEvent
const verification = new ViewInvalidation('verification')

/**
 * @internal One worker per view, with at most one generation and one read
 * in flight. The backing cache owns the shared event stream and its reconnect.
 */
export class LiveView<K, V, R = V> {
  private readonly predicate: ViewPredicate
  private readonly options: ViewOptions
  private readonly timeout: number
  private readonly interval?: number
  private readonly controller = new AbortController()
  private readonly signal = this.controller.signal
  private readonly abort?: Disposable
  private worker?: Promise<void>
  // Let consumers use their own Node typings' default event map.
  readonly events: EventEmitter = new EventEmitter()
  readonly observers: ViewObservers
  private active?: ViewGeneration<K, V, R>
  private published?: ViewGeneration<K, V, R>
  private terminal?: 'failed' | 'closed'
  private synchronized = 0
  private lastCause?: string
  private waiting?: PromiseWithResolvers<void>
  private deadline?: NodeJS.Timeout
  private expiresAt = 0
  private verify?: NodeJS.Timeout
  private failures = 0
  private publishedAt = 0

  static start<K, V, R = V> (cache: NamedCacheClient<K, V>, serializer: util.Serializer, lifecycle: EventEmitter,
                             predicate: filter.Filter, options: ViewOptions = {}, mode: ViewMode<V, R> = 'entries'): LiveView<K, V, R> {
    const view = new LiveView<K, V, R>(cache, serializer, lifecycle, predicate, options, mode)
    view.armDeadline()
    view.worker = view.run().catch(error => view.stop(error))
    return view
  }

  private constructor (private readonly cache: NamedCacheClient<K, V>, private readonly serializer: util.Serializer,
                       private readonly lifecycle: EventEmitter, predicate: filter.Filter, options: ViewOptions,
                       private readonly mode: ViewMode<V, R>) {
    const { signal, verifyIntervalMillis, ...limits } = options
    signal?.throwIfAborted()
    this.timeout = limit(limits.timeoutMillis ?? 30000)
    this.interval = verifyIntervalMillis === undefined ? undefined : limit(verifyIntervalMillis)
    this.predicate = new ViewPredicate(predicate, serializer)
    this.options = { ...limits, signal: this.signal }
    this.observers = new ViewObservers(cache.keySpace, serializer,
      limits.maxEntries ?? defaultViewEntries, limits.maxBytes ?? defaultViewBytes)
    this.lifecycle.prependListener(DESTROYED, this.destroy)
    this.lifecycle.prependListener(RELEASED, this.release)
    if (signal) this.abort = addAbortListener(signal, () => this.stop(signal.reason, 'closed'))
  }

  get state (): ViewState {
    return this.terminal ?? (this.ready ? 'ready' : 'recovering')
  }

  get metrics (): ViewMetrics {
    return Object.freeze({
      state: this.state,
      residentEntries: this.published?.size ?? 0,
      residentBytes: this.published?.residentBytes ?? 0,
      pendingKeys: this.active?.pendingKeys ?? 0,
      resyncCount: Math.max(0, this.synchronized - 1),
      lastCause: this.lastCause
    })
  }

  private changed (reset = false): void {
    const metrics = this.metrics
    // Do not run user callbacks inside the listener stream or a commit.
    queueMicrotask(() => {
      notify(this.events, 'state', metrics)
      if (reset) notify(this.events, 'reset', metrics)
      if (metrics.state === 'closed' || metrics.state === 'failed') this.events.removeAllListeners()
    })
  }

  get ready (): boolean {
    return !!this.published
  }

  whenReady (): Promise<void> {
    if (this.signal.aborted) return Promise.reject(this.signal.reason)
    if (this.ready) return Promise.resolve()
    this.waiting ??= Promise.withResolvers<void>()
    return this.waiting.promise
  }

  get current (): ViewGeneration<K, V, R> {
    this.signal.throwIfAborted()
    if (!this.published) throw new Error('View is not synchronized')
    return this.published
  }

  entries (): IterableIterator<[K, R | null]> {
    return this.current.entries()
  }

  private async run (): Promise<void> {
    while (!this.signal.aborted) {
      const generation = new ViewGeneration<K, V, R>(this.cache, this.serializer, this.lifecycle, this.predicate, this.options, this.mode)
      this.active = generation
      const reset = addAbortListener(generation.signal, () => this.withdraw(generation))
      try {
        await generation.start(() => this.publish(generation))
        await generation.maintain()
      } catch (error) {
        // Reject bad initial projections directly. Once open, a fresh image may
        // succeed after a source change. Never retry just the failed chunk.
        if (error instanceof ViewCapacityError || (!this.synchronized && error instanceof ViewProjectionError)) {
          this.stop(error)
        }
      } finally {
        reset[Symbol.dispose]()
        await generation.close()
      }
      this.signal.throwIfAborted()
      await this.backoff(generation.signal.reason)
    }
  }

  private publish (generation: ViewGeneration<K, V, R>): void {
    this.signal.throwIfAborted()
    if (performance.now() >= this.expiresAt) {
      this.stop(new Error('View synchronization timed out'))
      throw this.signal.reason
    }
    clearTimeout(this.deadline)
    this.deadline = undefined
    this.publishedAt = performance.now()
    this.published = generation
    this.synchronized++
    generation.publish(this.observers)
    if (this.synchronized > 1) this.changed()
    this.waiting?.resolve()
    this.waiting = undefined
    if (this.interval) {
      this.verify = setTimeout(() => generation.retire(verification), this.interval)
      this.verify.unref()
    }
  }

  private withdraw (generation: ViewGeneration<K, V, R>): void {
    this.active = undefined
    if (this.published !== generation) return
    this.published = undefined
    clearTimeout(this.verify)
    if (generation.caughtUpSince(this.publishedAt)) this.failures = 0
    const reason = generation.signal.reason
    if (this.signal.aborted || reason instanceof ViewCapacityError) return
    if (reason instanceof ViewInvalidation) {
      // The owner handles these terminal transitions in the same event turn.
      if (reason.kind === 'released' || reason.kind === 'destroyed') return
      this.lastCause = reason.kind
    } else if (reason instanceof ViewProjectionError) {
      this.lastCause = 'projection'
    } else {
      this.lastCause = reason instanceof ViewOverloadError ? 'overload' : 'reconciliation'
    }
    this.armDeadline()
    this.observers.reset()
    this.changed(true)
  }

  private armDeadline (): void {
    // This timer spans unsubscribe, backoff, both ACKs and every reload
    // attempt. Repeated gaps while loading cannot extend the waiting period.
    this.expiresAt = performance.now() + this.timeout
    this.deadline = setTimeout(() => this.stop(new Error('View synchronization timed out')), this.timeout)
  }

  private async backoff (cause: unknown): Promise<void> {
    if (cause === verification) return
    if (this.failures >= 5) {
      if (cause instanceof ViewOverloadError || cause instanceof ViewProjectionError) throw cause
      throw new Error('View recovery attempts exhausted', { cause })
    }
    const millis = Math.min(100 * 2 ** this.failures, 1000)
    this.failures++
    await delay(millis, undefined, { signal: this.signal })
  }

  private readonly destroy = (): void => this.stop(new Error('Backing cache destroyed'), 'closed')
  private readonly release = (): void => this.stop(new Error('Backing cache released'), 'closed')

  private stop (reason: unknown, state: 'failed' | 'closed' = 'failed'): void {
    if (this.signal.aborted) return
    this.terminal = state
    if (reason instanceof ViewCapacityError) this.lastCause = 'capacity'
    if (reason instanceof ViewProjectionError) this.lastCause = 'projection'
    this.observers.stop(state === 'failed' ? { reason } : undefined)
    this.controller.abort(reason)
    this.changed()
    clearTimeout(this.deadline)
    clearTimeout(this.verify)
    this.abort?.[Symbol.dispose]()
    this.lifecycle.off(DESTROYED, this.destroy)
    this.lifecycle.off(RELEASED, this.release)
    this.waiting?.reject(this.signal.reason)
    this.waiting = undefined
  }

  async close (): Promise<void> {
    this.stop(new Error('View closed'), 'closed')
    await this.worker
  }
}
