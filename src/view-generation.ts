/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { addAbortListener, EventEmitter } from 'node:events'
import { event } from './events'
import { filter, Filters } from './filters'
import type { KeyIdentity } from './key-identity'
import type { NamedCacheClient } from './named-cache-client'
import type { util } from './util'
import { ViewPredicate } from './view-predicate'

export interface ViewOptions {
  maxEntries?: number
  maxBytes?: number
  maxDirtyKeys?: number
  timeoutMillis?: number
  signal?: AbortSignal
}

const invalidations = [...Object.values(event.MapLifecycleEvent), event.ListenerLifecycleEvent.RESET]
const masks = filter.MapEventFilter

function limit (size: number): number {
  if (!Number.isSafeInteger(size) || size < 1 || size > 0x7fffffff) throw new RangeError('Invalid view limit')
  return size
}

// Only embed keys whose nested Java type is known. For other valid keys a
// full filtered read is safe, with local selection by the original identity.
function canRestrict (key: unknown, format: string): boolean {
  if (typeof key === 'string' || typeof key === 'boolean') return true
  if (typeof key === 'bigint') return format === 'pof'
  return typeof key === 'number' && Number.isInteger(key) && key >= -2147483648 && key <= 2147483647
}

/**
 * @internal One generation of a filtered values view. The cache handle owns
 * the stream. A gap permanently invalidates this image, even after reconnect.
 * Start returns only a complete image, with subsequent changes still queued.
 */
export class ViewGeneration<K, V> {
  private readonly predicate: ViewPredicate
  private readonly listener = new event.MapListener<K, V>()
  private readonly registered: filter.Filter[] = []
  private readonly controller = new AbortController()
  private readonly signal = this.controller.signal
  private readonly image = new Map<KeyIdentity, Buffer>()
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly maxDirtyKeys: number
  private readonly deadline: number
  private readonly timeout: number
  private dirty = new Set<KeyIdentity>()
  private batch = new Set<KeyIdentity>()
  private dirtyCount = 0
  private bytes = 0
  private ready = false
  private cleanup?: Promise<void>
  private readonly abort?: Disposable

  constructor (private readonly cache: NamedCacheClient<K, V>, private readonly serializer: util.Serializer,
               private readonly lifecycle: EventEmitter, predicate: filter.Filter, options: ViewOptions = {}) {
    this.timeout = limit(options.timeoutMillis ?? 30000)
    this.deadline = performance.now() + this.timeout
    this.maxEntries = limit(options.maxEntries ?? 100000)
    this.maxBytes = limit(options.maxBytes ?? 64 * 1024 * 1024)
    this.maxDirtyKeys = limit(options.maxDirtyKeys ?? 4096)
    options.signal?.throwIfAborted()
    this.predicate = new ViewPredicate(predicate, serializer)
    const signal = options.signal
    if (signal) this.abort = addAbortListener(signal, () => this.retire(signal.reason))
  }

  async start (): Promise<this> {
    const timer = setTimeout(() => this.retire(new Error('View bootstrap timed out')), this.timeout)
    try {
      for (const type of invalidations) this.lifecycle.on(type, this.invalidate)
      this.listener.on(event.ListenerLifecycleEvent.RESET, this.invalidate)
      for (const type of Object.values(event.MapEventType)) this.listener.on(type, this.record)
      // As in ContinuousQueryCache.configureSynchronization, cover removals
      // first and require updates within the view even if membership is stable.
      await this.subscribe(masks.DELETED | masks.UPDATED_LEFT, true)
      await this.subscribe(masks.INSERTED | masks.UPDATED_ENTERED | masks.UPDATED_WITHIN, false)
      await this.scan(this.predicate, this.image)
      while (this.dirty.size) await this.repair()
      // No await between the final empty check and publication.
      this.check()
      this.ready = true
      return this
    } catch (error) {
      this.retire(error)
      throw this.signal.reason
    } finally {
      clearTimeout(timer)
    }
  }

  private async subscribe (mask: number, lite: boolean): Promise<void> {
    this.check()
    const selector = Filters.event(this.predicate, mask)
    this.registered.push(selector)
    await this.cache.addMapListener(this.listener, selector, lite, this.signal)
  }

  private check (): void {
    this.signal.throwIfAborted()
    // A continuously resolving iterator can starve the deadline timer.
    if (performance.now() >= this.deadline) throw new Error('View bootstrap timed out')
  }

  private reserve (amount: number): void {
    this.bytes += amount
    if (this.bytes > this.maxBytes) throw new RangeError('View byte limit exceeded')
  }

  private readonly record = (change: event.MapEvent<K, V>): void => {
    try {
      const id = change.keyIdentity(this.cache.keySpace)
      if (this.dirty.has(id)) return
      // Count a key in both the in-flight batch and the queue only once.
      if (!this.batch.has(id)) this.dirtyCount++
      if (this.dirtyCount > this.maxDirtyKeys) throw new RangeError('View dirty key limit exceeded')
      this.reserve(id.length)
      this.dirty.add(id)
    } catch (error) {
      this.retire(error)
    }
  }

  private async repair (): Promise<void> {
    this.check()
    this.batch = this.dirty
    this.dirty = new Set()
    const keys = new Set<K>()
    for (const id of this.batch) {
      const key = this.cache.keySpace.decode<K>(id)
      if (!canRestrict(key, this.serializer.format)) break
      keys.add(key)
    }
    const restricted = keys.size === this.batch.size
    const query = restricted ? this.predicate.forKeys(keys) : this.predicate
    const updates = new Map<KeyIdentity, Buffer>()
    await this.scan(query, updates, restricted)
    this.check()
    // Only a successful complete query proves an omitted key is absent
    // from the view. It may have left, expired or been deleted.
    for (const id of this.batch) {
      this.bytes -= id.length
      const previous = this.image.get(id)
      if (previous) {
        this.bytes -= id.length + previous.length
        this.image.delete(id)
      }
    }
    this.batch.clear()
    this.dirtyCount = this.dirty.size
    if (this.image.size + updates.size > this.maxEntries) throw new RangeError('View entry limit exceeded')
    for (const [id, bytes] of updates) this.image.set(id, bytes)
  }

  private async scan (query: filter.Filter, target: Map<KeyIdentity, Buffer>, restricted = false): Promise<void> {
    this.check()
    for await (const row of this.cache.streamEntries(query, this.signal)) {
      this.check()
      const id = row.identity
      if (!row.valueBytes.length) throw new Error('Missing value in view response')
      if (this.batch.size && !this.batch.has(id)) {
        if (restricted) throw new Error('Unexpected key in view response')
        continue
      }
      if (target.has(id)) throw new Error('Duplicate key in view response')
      if (target.size >= this.maxEntries) throw new RangeError('View entry limit exceeded')
      this.reserve(id.length + row.valueBytes.length)
      target.set(id, Buffer.from(row.valueBytes))
    }
  }

  * entries (): IterableIterator<[K, V]> {
    this.signal.throwIfAborted()
    if (!this.ready) throw new Error('View is loading')
    for (const [id, bytes] of this.image) {
      this.signal.throwIfAborted()
      yield [this.cache.keySpace.decode<K>(id), this.serializer.deserialize(bytes)]
    }
  }

  private readonly invalidate = (): void => this.retire(new Error('View generation invalidated'))

  private retire (reason: unknown): void {
    if (this.signal.aborted) return
    this.controller.abort(reason)
    this.abort?.[Symbol.dispose]()
    this.listener.removeAllListeners()
    for (const type of invalidations) this.lifecycle.off(type, this.invalidate)
    this.image.clear()
    this.dirty.clear()
    this.batch.clear()
    this.cleanup = this.cache.detachView(this.listener, this.registered)
  }

  async close (): Promise<void> {
    this.retire(new Error('View closed'))
    await this.cleanup
  }
}
