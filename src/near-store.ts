/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { KeyIdentity } from './key-identity'
import type { NearCacheOptions, NearCacheStats } from './near-cache'

/** @internal A validated row. Typed reads decode a copy, encoded reads share an immutable frame. */
export interface NearValue<T> {
  readonly size: number
  read (): T
}

type Watch = (id: KeyIdentity, invalidate: () => void) => Promise<() => Promise<void>>
type Lease = { ready: Promise<() => Promise<void>>, timer?: NodeJS.Timeout, acknowledged: boolean }
type Rows<T> = Map<KeyIdentity, NearValue<T>>
export type NearLoader<T> = (keys: Set<KeyIdentity>, bulk: boolean) => Promise<Rows<T>>
type Resident<T> = { value: NearValue<T>, expires: number }
type Fill<T> = PromiseWithResolvers<Rows<T>>

function limit (value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('Near cache limits must be positive integers')
  return value
}

/** @internal Pending keys share the LRU order with residents. A slow fill
 * cannot displace newer reads merely because its response arrived last. */
export class NearStore<T> {
  private readonly slots = new Map<KeyIdentity, Resident<T> | Fill<T>>()
  private readonly leases = new Map<KeyIdentity, Lease>()
  private readonly retiring = new Map<Promise<void>, Lease>()
  private readonly reads = new Set<Pick<Fill<T>, 'reject'>>()
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly maxInFlight: number
  private readonly ttl: number
  private readonly counts = { hits: 0, misses: 0, bypasses: 0, evictions: 0, expirations: 0, invalidations: 0 }
  private residents = 0
  private bytes = 0
  private generation = 0
  private active = 0
  private available?: PromiseWithResolvers<void>
  private closed = false
  enabled = false

  constructor (options: NearCacheOptions, private readonly load: NearLoader<T>,
               private readonly blocked: (id: KeyIdentity) => boolean, private readonly watch?: Watch) {
    this.maxEntries = limit(options.maxEntries ?? 1000)
    this.maxBytes = limit(options.maxBytes ?? 16 * 1024 * 1024)
    this.maxInFlight = limit(options.maxInFlight ?? 256)
    this.ttl = limit(options.ttlMillis ?? 60000)
  }

  get stats (): NearCacheStats {
    return Object.freeze({ ...this.counts, residentEntries: this.residents, residentBytes: this.bytes })
  }

  /** Unstable JSON keys cannot share a fill. Their waiters still belong
   * to the reader and must retire with it, even if the RPC finishes later. */
  async bypass<U> (count: number, read: () => Promise<U>): Promise<U> {
    if (this.closed) throw new Error('Near cache closed')
    this.counts.bypasses += count
    const pending = Promise.withResolvers<U>()
    this.reads.add(pending)
    try {
      void read().then(pending.resolve, pending.reject)
      return await pending.promise
    } finally {
      this.reads.delete(pending)
    }
  }

  reset (): void {
    if (!this.closed) this.counts.invalidations += this.residents
    this.generation++
    for (const id of this.leases.keys()) this.release(id)
    this.slots.clear()
    this.residents = 0
    this.bytes = 0
  }

  close (): void {
    this.closed = true
    this.reset()
    for (const fill of this.reads) fill.reject(new Error('Near cache closed'))
    this.reads.clear()
    this.available?.resolve()
  }

  invalidate (id: KeyIdentity, reason: 'invalidations' | 'evictions' | 'expirations' = 'invalidations'): void {
    const slot = this.slots.get(id)
    if (slot && 'value' in slot) {
      this.counts[reason]++
      this.residents--
      this.bytes -= slot.value.size
    }
    this.slots.delete(id)
    this.release(id)
  }

  private release (id: KeyIdentity): void {
    const lease = this.leases.get(id)
    if (!lease) return
    this.leases.delete(id)
    clearTimeout(lease.timer)
    // An event can arrive before the subscribe ACK. Retire that specific
    // membership off the receiver, even if the same key is already refilling.
    const task = lease.ready.then(remove => remove(), () => {})
    this.retiring.set(task, lease)
    void task.finally(() => this.retiring.delete(task))
  }

  async retired (): Promise<void> {
    // A pending registration may be waiting on reconnect. Its continuation
    // removes the listener after the ACK without delaying reader shutdown.
    await Promise.all([...this.retiring].filter(([, lease]) => lease.acknowledged).map(([task]) => task))
  }

  private async subscribe (ids: Set<KeyIdentity>, fill: Fill<T>, watch: Watch): Promise<void> {
    const acks = []
    for (const id of ids) {
      if (this.slots.get(id) !== fill) continue
      // Stop retaining new keys if the server cannot retire old watches
      // as fast as callers cycle through the front.
      if (this.retiring.size >= this.maxInFlight) {
        this.slots.delete(id)
        continue
      }
      const invalidate = () => {
        if (this.leases.get(id) === lease) this.invalidate(id)
      }
      const lease = { ready: watch(id, invalidate), acknowledged: false }
      this.leases.set(id, lease)
      acks.push(lease.ready.then(() => { lease.acknowledged = true }))
    }
    await Promise.all(acks)
  }

  private lookup (id: KeyIdentity): Resident<T> | Fill<T> | undefined {
    const slot = this.slots.get(id)
    if (slot && 'value' in slot) {
      if (performance.now() >= slot.expires) {
        this.invalidate(id, 'expirations')
        return undefined
      }
      this.slots.delete(id)
      this.slots.set(id, slot)
    }
    return slot
  }

  async read (remaining: Set<KeyIdentity>, bulk: boolean): Promise<Rows<T>> {
    const rows: Rows<T> = new Map()
    while (remaining.size) {
      if (this.closed) throw new Error('Near cache closed')
      const work = this.plan(remaining, rows, bulk)
      if (work.length) {
        await Promise.all(work)
      } else if (remaining.size) {
        // All slots are in use. Wait for capacity without reserving another
        // token or starting an unbounded series of backing reads.
        this.available ??= Promise.withResolvers<void>()
        await this.available.promise
      }
    }
    return rows
  }

  private plan (remaining: Set<KeyIdentity>, rows: Rows<T>, bulk: boolean): Promise<void>[] {
    const work: Promise<void>[] = []
    const misses = new Set<KeyIdentity>()
    for (const id of remaining) {
      const eligible = this.enabled && !this.blocked(id)
      const slot = eligible ? this.lookup(id) : undefined
      if (!slot) {
        if (this.active + misses.size >= this.maxInFlight) break
        this.counts[eligible ? 'misses' : 'bypasses']++
        misses.add(id)
      } else if ('value' in slot) {
        this.counts.hits++
        rows.set(id, slot.value)
      } else {
        this.counts.misses++
        work.push(slot.promise.then(result => {
          const value = result.get(id)
          if (value) rows.set(id, value)
        }))
      }
      remaining.delete(id)
    }
    if (misses.size) work.push(this.start(misses, bulk, rows))
    return work
  }

  private start (ids: Set<KeyIdentity>, bulk: boolean, rows: Rows<T>): Promise<void> {
    const fill = Promise.withResolvers<Rows<T>>()
    this.active += ids.size
    this.reads.add(fill)
    if (this.enabled) {
      for (const id of ids) {
        if (!this.blocked(id)) this.slots.set(id, fill)
      }
    }
    void this.fetch(ids, bulk, fill)
    return fill.promise.then(result => {
      for (const [id, value] of result) rows.set(id, value)
    })
  }

  private async fetch (ids: Set<KeyIdentity>, bulk: boolean, fill: Fill<T>): Promise<void> {
    const generation = this.generation
    try {
      if (this.watch) await this.subscribe(ids, fill, this.watch)
      if (this.closed) return
      const result = await this.load(ids, bulk)
      if (this.enabled && generation === this.generation) {
        for (const [id, value] of result) {
          if (this.slots.get(id) === fill) this.retain(id, value)
        }
      }
      fill.resolve(result)
    } catch (error) {
      fill.reject(error)
    } finally {
      // A newer read may already own this key. Retire only our own tokens.
      for (const id of ids) {
        if (this.slots.get(id) === fill) this.invalidate(id)
      }
      this.active -= ids.size
      this.reads.delete(fill)
      this.available?.resolve()
      this.available = undefined
    }
  }

  private retain (id: KeyIdentity, value: NearValue<T>): void {
    const { size } = value
    if (size > this.maxBytes) return
    this.slots.set(id, { value, expires: performance.now() + this.ttl })
    const lease = this.leases.get(id)
    if (lease) lease.timer = setTimeout(() => this.invalidate(id, 'expirations'), this.ttl).unref()
    this.residents++
    this.bytes += size
    while (this.residents > this.maxEntries || this.bytes > this.maxBytes) {
      this.invalidate(this.slots.keys().next().value!, 'evictions')
    }
  }
}
