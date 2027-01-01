/*
 * Copyright (c) 2026, 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { addAbortListener, EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import type { ViewOptions, ViewProjection } from './continuous-query-cache'
import { event } from './events'
import { filter, Filters } from './filters'
import type { KeyIdentity } from './key-identity'
import type { NamedCacheClient, ViewEntry } from './named-cache-client'
import { Float64 } from './pof-values'
import type { util } from './util'
import { EventProjection } from './event-projection'
import { ServerExtraction, ViewPredicate } from './view-predicate'
import type { ViewObservers } from './view-changes'

/** @internal Operations required from either cache transport. */
export type ViewSource<K, V> = Pick<NamedCacheClient<K, V>,
  'keySpace' | 'streamViewKeys' | 'streamViewEntries' | 'streamViewExtraction' | 'addMapListener' | 'detachView'>

const { DESTROYED, RELEASED, TRUNCATED } = event.MapLifecycleEvent
const { RESET } = event.ListenerLifecycleEvent
const masks = filter.MapEventFilter
export const defaultViewEntries = 100000
export const defaultViewBytes = 64 * 1024 * 1024
export type ViewMode<V, R> = 'keys' | 'entries' | ServerExtraction | ViewProjection<V, R>
// Keys-only membership and null projections occupy no resident value bytes.
const membership = Buffer.alloc(0)

export class ViewInvalidation extends Error {
  constructor (readonly kind: 'listener-reset' | 'truncate' | 'destroyed' | 'released' | 'verification') {
    super('View generation invalidated by ' + kind)
  }
}

export class ViewProjectionError extends Error {}
export class ViewCapacityError extends RangeError {}
export class ViewOverloadError extends RangeError {}

export function limit (size: number): number {
  if (!Number.isSafeInteger(size) || size < 1 || size > 0x7fffffff) throw new RangeError('Invalid view limit')
  return size
}

// Local index probes must use exactly the same encoding as resident results.
export function encodeProjection (serializer: util.Serializer, result: unknown): Buffer {
  if (result === null) return membership
  if (result === undefined) throw new TypeError('Undefined projection')
  if (typeof (result as { then?: unknown }).then === 'function') {
    // A JS caller may have supplied an async mapper. Observe its rejection.
    void Promise.resolve(result).catch(() => undefined)
    throw new TypeError('Asynchronous projection')
  }
  const bytes = serializer.serialize(result)
  if (!bytes.length || !isDeepStrictEqual(result, serializer.deserialize(bytes))) {
    throw new TypeError('Projection does not round-trip through the session serializer')
  }
  return bytes
}

// The caller decodes a validated wire identity. InKeySetFilter uses the same
// boxed POF roots and registered writers as ordinary cache operations.
function restrictionKey<K> (key: K, format: string): K | Float64 | undefined {
  if (format === 'pof') {
    // Map and Set normalize -0 to +0, which would serialize as Integer zero.
    return Object.is(key, -0) ? new Float64(-0) : key
  }
  if (typeof key === 'string' || typeof key === 'boolean') return key
  if (typeof key === 'number' && Number.isInteger(key) && key >= -2147483648 && key <= 2147483647) return key
  return undefined
}

/**
 * @internal One generation of a filtered view. The cache handle owns
 * the stream. A gap permanently invalidates this image, even after reconnect.
 * Start returns only a complete image, with subsequent changes still queued.
 */
export class ViewGeneration<K, V, R = V> {
  private readonly predicate: ViewPredicate
  private readonly listener = new event.MapListener<K, V>()
  private readonly registered: filter.Filter[] = []
  private readonly controller = new AbortController()
  readonly signal: AbortSignal = this.controller.signal
  private readonly image = new Map<KeyIdentity, Buffer>()
  private observers?: ViewObservers
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly maxDirtyKeys: number
  private deadline: number
  private readonly timeout: number
  private dirty = new Set<KeyIdentity>()
  private batch = new Set<KeyIdentity>()
  private dirtyCount = 0
  private pendingSince?: number
  private bytes = 0
  private imageBytes = 0
  private committed = 0
  private ready = false
  private wake?: () => void
  private cleanup?: Promise<void>
  private readonly abort?: Disposable

  constructor (private readonly cache: ViewSource<K, V>, private readonly serializer: util.Serializer,
               private readonly lifecycle: EventEmitter, predicate: filter.Filter, options: ViewOptions = {},
               private readonly mode: ViewMode<V, R> = 'entries') {
    this.timeout = limit(options.timeoutMillis ?? 30000)
    this.deadline = performance.now() + this.timeout
    this.maxEntries = limit(options.maxEntries ?? defaultViewEntries)
    this.maxBytes = limit(options.maxBytes ?? defaultViewBytes)
    this.maxDirtyKeys = limit(options.maxDirtyKeys ?? 4096)
    options.signal?.throwIfAborted()
    this.predicate = predicate instanceof ViewPredicate ? predicate : new ViewPredicate(predicate, serializer)
    const signal = options.signal
    if (signal) this.abort = addAbortListener(signal, () => this.retire(signal.reason))
  }

  get size (): number { return this.image.size }
  get residentBytes (): number { return this.committed }
  get pendingKeys (): number { return this.dirtyCount }

  /** Attach only after bootstrap and all of its catch-up reads are complete. */
  publish (observers: ViewObservers): void {
    this.observers = observers
    observers.publish(this.image)
  }

  has (key: K): boolean {
    return this.image.has(this.cache.keySpace.fromKey(key))
  }

  get (key: K): R | null | undefined {
    const bytes = this.image.get(this.cache.keySpace.fromKey(key))
    return bytes && this.decode(bytes)
  }

  private decode (bytes: Buffer): R | null {
    return bytes === membership ? null : this.serializer.deserialize(Buffer.from(bytes))
  }

  async start (publish?: () => void): Promise<this> {
    const timer = setTimeout(() => this.retire(new Error('View bootstrap timed out')), this.timeout)
    try {
      for (const [type, invalidate] of this.invalidations) this.lifecycle.prependListener(type, invalidate)
      this.listener.on(RESET, this.reset)
      for (const type of Object.values(event.MapEventType)) this.listener.on(type, this.record)
      // As in ContinuousQueryCache.configureSynchronization, cover removals
      // first. Only value views need changes within the matching set.
      await this.subscribe(masks.DELETED | masks.UPDATED_LEFT, true)
      const entering = masks.INSERTED | masks.UPDATED_ENTERED
      if (this.mode === 'keys') await this.subscribe(entering, true)
      else await this.subscribe(entering | masks.UPDATED_WITHIN, false)
      await this.scan(this.predicate, this.image)
      await this.drain(() => {
        this.committed = this.imageBytes
        this.ready = true
        publish?.()
      })
      return this
    } catch (error) {
      this.retire(error)
      throw this.signal.reason
    } finally {
      clearTimeout(timer)
    }
  }

  /** One consumer per generation. Wake on the first change only. The
   * current image stays readable until an entire repair can be applied. */
  async maintain (): Promise<never> {
    try {
      while (!this.signal.aborted) {
        if (!this.dirty.size) await new Promise<void>(resolve => { this.wake = resolve })
        this.signal.throwIfAborted()
        // Coalesce a burst without scheduling a task for each event.
        await setImmediate(undefined, { signal: this.signal })
        this.deadline = performance.now() + this.timeout
        const timer = setTimeout(() => this.retire(new Error('View reconciliation timed out')), this.timeout)
        try {
          await this.drain()
        } finally {
          clearTimeout(timer)
        }
      }
    } catch (error) {
      this.retire(error)
    }
    throw this.signal.reason
  }

  private async drain (publish?: () => void): Promise<void> {
    let passes = 0
    while (this.dirty.size) {
      if (++passes > 64) throw new ViewOverloadError('View overloaded by sustained changes')
      await this.repair()
    }
    // No await between the final empty check and publication.
    this.check()
    publish?.()
  }

  private async subscribe (mask: number, lite: boolean): Promise<void> {
    this.check()
    const selector = this.mode instanceof ServerExtraction && !lite
      ? new EventProjection(this.predicate, this.mode.property, mask)
      : Filters.event(this.predicate, mask)
    this.registered.push(selector)
    await this.cache.addMapListener(this.listener, selector, lite, this.signal)
  }

  private check (): void {
    this.signal.throwIfAborted()
    // A continuously resolving iterator can starve the deadline timer.
    if (performance.now() >= this.deadline) {
      throw new Error(this.ready ? 'View reconciliation timed out' : 'View bootstrap timed out')
    }
  }

  private reserve (amount: number): void {
    this.bytes += amount
    if (this.bytes > this.maxBytes) throw new ViewOverloadError('View working byte limit exceeded')
  }

  /** Time spent attempting a stalled repair does not establish stability. */
  caughtUpSince (publishedAt: number): boolean {
    return (this.pendingSince ?? performance.now()) - publishedAt >= 1000
  }

  private readonly record = (change: event.MapEvent<K, V>): void => {
    try {
      const id = change.keyIdentity(this.cache.keySpace)
      if (this.dirty.has(id)) return
      this.pendingSince ??= performance.now()
      // Count a key in both the in-flight batch and the queue only once.
      if (!this.batch.has(id)) this.dirtyCount++
      if (this.dirtyCount > this.maxDirtyKeys) throw new ViewOverloadError('View dirty key limit exceeded')
      this.reserve(id.length)
      this.dirty.add(id)
      this.wake?.()
      this.wake = undefined
    } catch (error) {
      this.retire(error)
    }
  }

  private async repair (): Promise<void> {
    this.check()
    this.batch = this.dirty
    this.dirty = new Set()
    let retained = this.image.size
    let retainedBytes = this.imageBytes
    for (const id of this.batch) {
      const previous = this.image.get(id)
      if (previous) {
        retained--
        retainedBytes -= id.length + previous.length
      }
    }
    this.imageBytes = retainedBytes
    const updates = await this.readBatch()
    this.check()
    // A new event during any chunk supersedes the provisional answer for
    // that key. Keep its committed row until a subsequent clean read.
    retained += this.discardStale(updates)
    if (retained + updates.size > this.maxEntries) throw new ViewCapacityError('View entry limit exceeded')
    this.observers?.prepareIndexes(this.imageBytes)
    // Only a successful complete query proves an omitted key is absent
    // from the view. It may have left, expired or been deleted.
    for (const id of this.batch) {
      this.bytes -= id.length
      if (this.dirty.has(id)) continue
      const previous = this.image.get(id)
      this.observers?.change(id, previous, updates.get(id))
      if (previous) {
        this.bytes -= id.length + previous.length
        this.image.delete(id)
      }
    }
    this.batch.clear()
    this.dirtyCount = this.dirty.size
    if (!this.dirtyCount) this.pendingSince = undefined
    for (const [id, bytes] of updates) this.image.set(id, bytes)
    this.committed = this.imageBytes
  }

  private discardStale (updates: Map<KeyIdentity, Buffer>): number {
    let retained = 0
    for (const id of this.batch) {
      if (!this.dirty.has(id)) continue
      const staged = updates.get(id)
      if (staged) {
        updates.delete(id)
        this.imageBytes -= id.length + staged.length
        this.bytes -= id.length + staged.length
      }
      const previous = this.image.get(id)
      if (previous) {
        retained++
        this.imageBytes += id.length + previous.length
      }
    }
    return retained
  }

  private async readBatch (): Promise<Map<KeyIdentity, Buffer>> {
    const updates = new Map<KeyIdentity, Buffer>()
    const keys = new Map<K | Float64, KeyIdentity>()
    for (const id of this.batch) {
      const key = restrictionKey(this.cache.keySpace.decode<K>(id), this.serializer.format)
      if (key === undefined || keys.has(key)) {
        await this.scan(this.predicate, updates)
        return updates
      }
      keys.set(key, id)
    }
    // Share one deadline and staging map across all chunks. An error on the
    // last RPC discards the first one's results too.
    const chunk = new Map<K | Float64, KeyIdentity>()
    for (const [key, id] of keys) {
      chunk.set(key, id)
      if (chunk.size === 256) {
        await this.restricted(chunk, updates)
        chunk.clear()
      }
    }
    if (chunk.size) await this.restricted(chunk, updates)
    return updates
  }

  private async restricted (keys: Map<K | Float64, KeyIdentity>, target: Map<KeyIdentity, Buffer>): Promise<void> {
    await this.scan(this.predicate.forKeys(new Set(keys.keys())), target, new Set(keys.values()))
  }

  private async scan (query: filter.Filter, target: Map<KeyIdentity, Buffer>, requested?: Set<KeyIdentity>): Promise<void> {
    this.check()
    if (this.mode instanceof ServerExtraction) {
      await this.extract(query, this.mode, target, requested)
      return
    }
    const rows = this.mode === 'keys'
      ? this.cache.streamViewKeys(query, this.signal)
      : this.cache.streamViewEntries(query, this.signal)
    for await (const row of rows) {
      this.check()
      const id = typeof row === 'string' ? row : row.identity
      if (typeof row !== 'string' && !row.valueBytes.length) throw new Error('Missing value in view response')
      if (requested && !requested.has(id)) throw new Error('Unexpected key in view response')
      if (this.batch.size && !this.batch.has(id)) continue
      this.stage(target, id, row)
    }
  }

  // v0 can finish a failed InvokeAll with clean EOF. Verify the exact
  // matching key set independently before treating omissions as deletes.
  private async extract (query: filter.Filter, mode: ServerExtraction, target: Map<KeyIdentity, Buffer>,
                         requested?: Set<KeyIdentity>): Promise<void> {
    const expected = new Set<KeyIdentity>()
    let bytes = 0
    for await (const id of this.cache.streamViewKeys(query, this.signal)) {
      this.check()
      if (requested && !requested.has(id)) throw new Error('Unexpected key in view response')
      if (expected.has(id)) throw new Error('Duplicate extracted view key')
      bytes += id.length
      if (expected.size >= this.maxEntries || bytes > this.maxBytes) {
        throw new ViewCapacityError('Extracted view key limit exceeded')
      }
      expected.add(id)
    }
    for await (const row of this.cache.streamViewExtraction(query, mode.property, this.signal)) {
      this.check()
      if (!expected.delete(row.identity)) throw new Error('Unexpected extracted view key')
      if (!this.batch.size || this.batch.has(row.identity)) this.stage(target, row.identity, row)
    }
    if (expected.size) throw new Error('Incomplete extracted view response')
  }

  private valueBytes (row: ViewEntry<K, V>): Uint8Array {
    const project = this.mode
    if (project instanceof ServerExtraction) return encodeProjection(this.serializer, row.value)
    if (typeof project !== 'function') return row.valueBytes
    try {
      return encodeProjection(this.serializer, project(row.value))
    } catch (cause) {
      throw new ViewProjectionError('View projection failed', { cause })
    }
  }

  private stage (target: Map<KeyIdentity, Buffer>, id: KeyIdentity, row: KeyIdentity | ViewEntry<K, V>): void {
    if (target.has(id)) throw new Error('Duplicate key in view response')
    if (target.size >= this.maxEntries) throw new ViewCapacityError('View entry limit exceeded')
    const bytes = typeof row === 'string' ? membership : this.valueBytes(row)
    // A mapper can synchronously close the view or abort its signal.
    this.signal.throwIfAborted()
    const size = id.length + bytes.length
    this.imageBytes += size
    if (this.imageBytes > this.maxBytes) throw new ViewCapacityError('View byte limit exceeded')
    this.reserve(size)
    target.set(id, bytes === membership ? membership : Buffer.from(bytes))
  }

  * keys (): IterableIterator<K> {
    this.signal.throwIfAborted()
    if (!this.ready) throw new Error('View is loading')
    for (const id of Array.from(this.image.keys())) {
      this.signal.throwIfAborted()
      yield this.cache.keySpace.decode<K>(id)
    }
    this.signal.throwIfAborted()
  }

  * entries (): IterableIterator<[K, R | null]> {
    this.signal.throwIfAborted()
    if (!this.ready) throw new Error('View is loading')
    // Capture references once. Repairs replace buffers, never mutate them.
    for (const [id, bytes] of Array.from(this.image)) {
      this.signal.throwIfAborted()
      yield [this.cache.keySpace.decode<K>(id), this.decode(bytes)]
    }
    // A reset can clear the map while the consumer holds a yielded row.
    this.signal.throwIfAborted()
  }

  private readonly reset = (): void => this.retire(new ViewInvalidation('listener-reset'))
  private readonly invalidations = new Map<string, () => void>([
    [RESET, this.reset],
    [TRUNCATED, () => this.retire(new ViewInvalidation('truncate'))],
    [DESTROYED, () => this.retire(new ViewInvalidation('destroyed'))],
    [RELEASED, () => this.retire(new ViewInvalidation('released'))]
  ])

  retire (reason: unknown): void {
    if (this.signal.aborted) return
    this.controller.abort(reason)
    this.wake?.()
    this.wake = undefined
    this.abort?.[Symbol.dispose]()
    this.listener.removeAllListeners()
    for (const [type, invalidate] of this.invalidations) this.lifecycle.off(type, invalidate)
    this.image.clear()
    this.dirty.clear()
    this.batch.clear()
    this.cleanup = this.cache.detachView(this.listener, this.registered, Math.min(this.timeout, 5000))
  }

  async close (): Promise<void> {
    this.retire(new Error('View closed'))
    await this.cleanup
  }
}
