/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { Metadata } from '@grpc/grpc-js'
import { addAbortListener } from 'node:events'
import type { KeyIdentity, KeySpace } from './key-identity'
import { alarm, timeout } from './v1/transport'

export interface ReadBundleOptions {
  /** Maximum number of callers, including duplicates, per GetAll. */
  maxSize: number
  /** Maximum time to collect a batch, in milliseconds. */
  delayMillis: number
}

export interface BundleGetOptions {
  signal?: AbortSignal
  /** Absolute Unix milliseconds or Date. Includes the collection delay. */
  deadline?: number | Date
  /** A request with custom metadata is always sent separately. */
  metadata?: Metadata
}

export interface ReadBundler<K, V> {
  /** A missing entry returns undefined. A stored null returns null. */
  get (key: K, options?: BundleGetOptions): Promise<V | null | undefined>
  readonly closed: boolean
  /** Cancel all remaining calls and leave the source map open. */
  close (): void
}

type BatchRead = (keys: Set<KeyIdentity>, signal: AbortSignal, metadata?: Metadata) =>
  AsyncIterable<[KeyIdentity, Buffer]>
type Slot = {
  id: KeyIdentity
  deadline: number
  fail: (reason: unknown) => void
  deliver: (value?: Buffer) => void
}
type Batch = { slots: Set<Slot>, controller: AbortController, timer?: NodeJS.Timeout }

/** @internal One independently cancellable bucket of overlapping get calls. */
export class Bundler<K, V> implements ReadBundler<K, V> {
  private readonly active = new Set<Batch>()
  private collecting?: Batch
  private readonly size: number
  private readonly delay: number
  private stopped = false

  constructor (options: ReadBundleOptions, private readonly space: KeySpace,
               private readonly deadline: () => number, private readonly read: BatchRead,
               private readonly decode: (bytes: Buffer) => V | null, private readonly detach: () => void) {
    this.size = options.maxSize
    this.delay = options.delayMillis
    for (const value of [this.size, this.delay]) {
      if (!Number.isInteger(value) || value < 1 || value > 0x7fffffff) throw new RangeError('Invalid read bundle limit')
    }
  }

  get closed (): boolean { return this.stopped }

  close (): void {
    if (this.stopped) return
    this.stopped = true
    this.detach()
    for (const batch of this.active) {
      for (const slot of batch.slots) slot.fail(new Error('Read bundler closed'))
    }
  }

  async get (key: K, options: BundleGetOptions = {}): Promise<V | null | undefined> {
    const { signal, metadata } = options
    signal?.throwIfAborted()
    const deadline = Number(options.deadline ?? this.deadline())
    const id = this.space.fromKey(key)
    const headers = metadata?.clone()
    if (this.stopped) throw new Error('Read bundler closed')
    if (!(deadline > Date.now())) throw timeout('Bundled read')
    signal?.throwIfAborted()
    const batch = (!headers && this.collecting) || this.create(headers)
    return new Promise((resolve, reject) => {
      const leave = () => {
        cancelTimer()
        abort?.[Symbol.dispose]()
        if (batch.slots.delete(slot) && !batch.slots.size) this.retire(batch)
      }
      const fail = (error: unknown) => { leave(); reject(error) }
      const slot: Slot = {
        id, deadline, fail,
        deliver: bytes => {
          try {
            const value = bytes ? this.decode(Buffer.from(bytes)) : undefined
            if (deadline <= Date.now()) return fail(timeout('Bundled read'))
            leave()
            resolve(value)
          } catch (error) { fail(error) }
        }
      }
      const cancelTimer = alarm(deadline, () => fail(timeout('Bundled read')))
      const abort = signal && addAbortListener(signal, () => fail(signal.reason))
      batch.slots.add(slot)
      if (headers || batch.slots.size >= this.size) void this.flush(batch, headers)
    })
  }

  private create (headers?: Metadata): Batch {
    const batch: Batch = { slots: new Set(), controller: new AbortController() }
    this.active.add(batch)
    if (!headers) {
      this.collecting = batch
      batch.timer = setTimeout(() => { void this.flush(batch) }, this.delay)
    }
    return batch
  }

  private retire (batch: Batch): void {
    if (this.collecting === batch) this.collecting = undefined
    clearTimeout(batch.timer)
    this.active.delete(batch)
    batch.controller.abort()
  }

  private async flush (batch: Batch, headers?: Metadata): Promise<void> {
    if (this.collecting === batch) this.collecting = undefined
    clearTimeout(batch.timer)
    const ids = new Set<KeyIdentity>()
    for (const slot of batch.slots) {
      if (slot.deadline <= Date.now()) slot.fail(timeout('Bundled read'))
      else ids.add(slot.id)
    }
    if (!ids.size) return
    const rows = new Map<KeyIdentity, Buffer>()
    try {
      for await (const [key, value] of this.read(ids, batch.controller.signal, headers)) {
        if (!ids.has(key) || rows.has(key)) throw new Error('Unexpected or duplicate bundled key')
        rows.set(key, value)
      }
      for (const slot of batch.slots) slot.deliver(rows.get(slot.id))
    } catch (error) {
      for (const slot of batch.slots) slot.fail(error)
    }
  }
}
