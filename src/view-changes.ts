/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { addAbortListener } from 'node:events'
import type { KeyIdentity, KeySpace } from './key-identity'
import type { util } from './util'
import { limit, ViewCapacityError } from './view-generation'
import { ProjectionIndex, type ViewIndex } from './view-index'

/** Limits apply independently to each subscription, including replay. */
export interface ViewChangeOptions {
  /** Maximum pending rows and markers. Defaults to the view's entry limit plus two. */
  maxPending?: number
  /** Combined key identity, old and new bytes. Defaults to the view's byte limit. */
  maxBytes?: number
  /** Abort this subscription without closing the view. */
  signal?: AbortSignal
}

/** @inline */
type Marker = Readonly<{ kind: 'reset' | 'synchronized', generation: number }>
/** A membership transition or an image boundary. No values are loaded. */
export type ViewKeyChange<K> = Marker | Readonly<{ kind: 'insert' | 'delete', generation: number, key: K }>

/** Only present sides have a value field. A present value may be null. */
export type ViewChange<K, V> = Marker | Readonly<{ generation: number, key: K } & (
  { kind: 'insert', newValue: V | null } |
  { kind: 'update', oldValue: V | null, newValue: V | null } |
  { kind: 'delete', oldValue: V | null }
)>

/** One lazy consumer. Breaking out of a for-await loop releases its queue. */
export interface ViewSubscription<T> extends AsyncIterableIterator<T, void> {
  readonly closed: boolean
  close (): Promise<void>
  return (): Promise<IteratorResult<T, void>>
}

type Change = { generation: number, key: KeyIdentity, before?: Buffer, after?: Buffer }
type Notice = Marker | Change
type Failure = { reason: unknown }

function size (notice: Notice): number {
  return 'key' in notice ? notice.key.length + (notice.before?.length ?? 0) + (notice.after?.length ?? 0) : 0
}

// Hold immutable frame references until next(). No application decoders,
// including registered POF readers, run inside a commit.
class ChangeQueue {
  private readonly items = new Map<number, Notice>()
  private head = 0
  private bytes = 0
  private wake?: () => void
  private abort?: Disposable
  private failure?: Failure
  closed = false

  constructor (private readonly owner: ViewObservers, private readonly count: number, private readonly budget: number) {}

  start (signal?: AbortSignal): void {
    signal?.throwIfAborted()
    if (signal) this.abort = addAbortListener(signal, () => this.finish({ reason: signal.reason }))
    this.owner.attach(this)
  }

  private clear (): void {
    this.items.clear()
    this.head = 0
    this.bytes = 0
  }

  finish (failure?: Failure): void {
    if (this.closed) return
    this.closed = true
    this.failure = failure
    this.clear()
    this.owner.detach(this)
    this.abort?.[Symbol.dispose]()
    this.wake?.()
    this.wake = undefined
  }

  push (item: Notice): void {
    if ('kind' in item && item.kind === 'reset') this.clear()
    const cost = size(item)
    if (this.items.size >= this.count || cost > this.budget - this.bytes) {
      this.finish({ reason: new ViewCapacityError('View change subscription capacity exceeded') })
      return
    }
    this.items.set(this.head + this.items.size, item)
    this.bytes += cost
    this.wake?.()
    this.wake = undefined
  }

  replay (image: ReadonlyMap<KeyIdentity, Buffer>, generation: number): void {
    for (const [key, after] of image) {
      this.push({ key, after, generation })
      if (this.closed) return
    }
    this.push({ kind: 'synchronized', generation })
  }

  private take (): Notice {
    const item = this.items.get(this.head)!
    this.items.delete(this.head++)
    this.bytes -= size(item)
    if (!this.items.size) this.head = 0
    return item
  }

  async read<T> (decode: (change: Change) => T): Promise<IteratorResult<T | Marker, void>> {
    while (!this.closed) {
      if (!this.items.size) {
        await new Promise<void>(resolve => { this.wake = resolve })
        continue
      }
      const item = this.take()
      if ('kind' in item) return { done: false, value: Object.freeze(item) }
      const value = decode(item)
      // A decoder can synchronously close the consumer or retire this image.
      if (!this.closed && this.owner.current(item.generation)) return { done: false, value: Object.freeze(value) }
    }
    if (this.failure) {
      const { reason } = this.failure
      this.failure = undefined
      throw reason
    }
    return { done: true, value: undefined }
  }
}

/** @internal Local consumers of complete images and committed repairs. */
export class ViewObservers {
  private readonly queues = new Set<ChangeQueue>()
  private readonly indexes = new Set<ProjectionIndex>()
  private image?: ReadonlyMap<KeyIdentity, Buffer>
  private generation = 0
  private terminal?: { failure?: Failure }

  constructor (private readonly keys: KeySpace, private readonly serializer: util.Serializer,
               private readonly maxEntries: number, private readonly maxBytes: number) {}

  current (generation: number): boolean {
    return this.image !== undefined && generation === this.generation
  }

  attach (queue: ChangeQueue): void {
    if (this.terminal) {
      queue.finish(this.terminal.failure)
      return
    }
    this.queues.add(queue)
    if (this.image) queue.replay(this.image, this.generation)
  }

  detach (queue: ChangeQueue): void {
    this.queues.delete(queue)
  }

  publish (image: ReadonlyMap<KeyIdentity, Buffer>): void {
    this.image = image
    this.generation++
    for (const queue of this.queues) queue.replay(image, this.generation)
  }

  index<K, R> (bytes: number, maxBytes?: number): ViewIndex<K, R> {
    const index = new ProjectionIndex(limit(maxBytes ?? this.maxBytes), this.keys, this.serializer,
      () => this.indexes.delete(index))
    index.build(this.image!, bytes)
    this.indexes.add(index)
    return Object.freeze({
      generation: this.generation,
      get closed () { return index.closed },
      get residentBytes () { return index.residentBytes },
      keys: (value: R | null) => index.lookup<K>(value),
      rangeKeys: (lower?: R | null, upper?: R | null, includeLower?: boolean, includeUpper?: boolean) =>
        index.range<K>(lower, upper, includeLower, includeUpper),
      close: () => index.close()
    })
  }

  prepareIndexes (bytes: number): void {
    for (const index of this.indexes) index.prepare(bytes)
  }

  change (key: KeyIdentity, before?: Buffer, after?: Buffer): void {
    if (!this.queues.size && !this.indexes.size) return
    if (before === after || (before && after && before.equals(after))) return
    for (const index of this.indexes) index.change(key, before, after)
    if (!this.queues.size) return
    const item = { key, before, after, generation: this.generation }
    for (const queue of this.queues) queue.push(item)
  }

  reset (): void {
    this.image = undefined
    for (const index of this.indexes) index.close(new Error('View index generation invalidated'))
    for (const queue of this.queues) queue.push({ kind: 'reset', generation: this.generation })
  }

  stop (failure?: Failure): void {
    this.terminal = { failure }
    this.image = undefined
    for (const index of this.indexes) index.close()
    for (const queue of this.queues) queue.finish(failure)
  }

  keyChanges<K> (options?: ViewChangeOptions): ViewSubscription<ViewKeyChange<K>> {
    return this.subscribe<ViewKeyChange<K>>(options, ({ generation, key, before }) => ({
      generation, key: this.keys.decode<K>(key), kind: before ? 'delete' : 'insert'
    }))
  }

  changes<K, V> (options?: ViewChangeOptions): ViewSubscription<ViewChange<K, V>> {
    const decode = (bytes: Buffer): V | null => bytes.length ? this.serializer.deserialize(Buffer.from(bytes)) : null
    return this.subscribe<ViewChange<K, V>>(options, ({ generation, key, before, after }) => {
      const row = { generation, key: this.keys.decode<K>(key) }
      if (!before) return { ...row, kind: 'insert', newValue: decode(after!) }
      if (!after) return { ...row, kind: 'delete', oldValue: decode(before) }
      return { ...row, kind: 'update', oldValue: decode(before), newValue: decode(after) }
    })
  }

  private subscribe<T> (options: ViewChangeOptions | undefined, decode: (change: Change) => T): ViewSubscription<T | Marker> {
    const { signal, maxPending, maxBytes } = options ?? {}
    const count = maxPending === undefined ? this.maxEntries + 2 : limit(maxPending)
    const queue = new ChangeQueue(this, count, limit(maxBytes ?? this.maxBytes))
    let started = false
    let reading = false
    const iterator: ViewSubscription<T | Marker> = {
      get closed () { return queue.closed },
      [Symbol.asyncIterator]: () => iterator,
      async next () {
        if (reading) throw new Error('Only one pending read per view subscription is allowed')
        reading = true
        try {
          if (!started && !queue.closed) {
            started = true
            queue.start(signal)
          }
          return await queue.read(decode)
        } catch (error) {
          queue.finish()
          throw error
        } finally {
          reading = false
        }
      },
      return () {
        queue.finish()
        return Promise.resolve({ done: true, value: undefined })
      },
      close () {
        queue.finish()
        return Promise.resolve()
      }
    }
    return Object.freeze(iterator)
  }
}
