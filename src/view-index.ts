/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { KeyIdentity, KeySpace } from './key-identity'
import type { util } from './util'
import { encodeProjection, ViewCapacityError } from './view-generation'

export interface ViewIndexOptions {
  /** Independent budget for encoded rows. Defaults to the view's byte limit. */
  maxBytes?: number
}

/** A local equality index over one synchronized generation of a projected view. */
export interface ViewIndex<K, R> {
  readonly generation: number
  readonly closed: boolean
  /** Key identity and projected frame lengths, charged once per row. */
  readonly residentBytes: number
  /** Detached keys in unspecified order. Throws after close, overflow or reset. */
  keys (value: R | null): readonly K[]
  /** Ascending scalar projections. A null or omitted bound leaves that end open. */
  rangeKeys (lower?: R | null, upper?: R | null, includeLower?: boolean, includeUpper?: boolean): readonly K[]
  /** Discard only this index. Safe to call repeatedly. */
  close (): void
}

/** @internal Bucket labels preserve each frame byte, including width tags.
 * The empty label denotes a present null projection. */
export class ProjectionIndex {
  private readonly buckets = new Map<string, Set<KeyIdentity>>()
  private directory?: string[]
  private bytes = 0
  private failure?: Error

  constructor (private readonly budget: number, private readonly keySpace: KeySpace,
               private readonly serializer: util.Serializer, private detach?: () => void) {}

  build (image: ReadonlyMap<KeyIdentity, Buffer>, bytes: number): void {
    this.prepare(bytes)
    this.check()
    for (const [key, value] of image) this.add(key, value)
  }

  get closed (): boolean { return !!this.failure }
  get residentBytes (): number { return this.bytes }

  close (reason = new Error('View index is closed')): void {
    if (this.failure) return
    this.failure = reason
    this.buckets.clear()
    this.directory = undefined
    this.bytes = 0
    this.detach?.()
    this.detach = undefined
  }

  private check (): void {
    if (this.failure) throw this.failure
  }

  lookup<K> (value: unknown): readonly K[] {
    this.check()
    const label = encodeProjection(this.serializer, value).toString('latin1')
    // Both the result codec and registered key readers can retire the image.
    this.check()
    const keys: K[] = []
    const bucket = this.buckets.get(label)
    if (bucket) {
      for (const key of bucket) {
        keys.push(this.keySpace.decode<K>(key))
        this.check()
      }
    }
    return Object.freeze(keys)
  }

  // Retain only the ordered bucket labels. Entries tied in scalar order
  // may have different wire representations and remain distinct for keys().
  range<K> (lower?: unknown, upper?: unknown, includeLower = true, includeUpper = true): readonly K[] {
    this.check()
    for (const bound of [lower, upper]) {
      if (bound != null) {
        scalar(bound)
        encodeProjection(this.serializer, bound)
        this.check()
      }
    }
    const decode = (label: string) => {
      const value = this.serializer.deserialize(Buffer.from(label, 'latin1'))
      this.check()
      return scalar(value)
    }
    if (!this.directory) {
      const rows = Array.from(this.buckets.keys()).filter(Boolean).map(label => ({ label, rank: decode(label) }))
      rows.sort((a, b) => compare(a.rank, b.rank))
      this.directory = rows.map(row => row.label)
    }
    const labels = this.directory
    const offset = (value: unknown, after: boolean) => {
      const rank = scalar(value)
      let low = 0
      let high = labels.length
      while (low < high) {
        const mid = Math.floor((low + high) / 2)
        const order = compare(decode(labels[mid]), rank)
        if (order < 0 || (order === 0 && after)) low = mid + 1
        else high = mid
      }
      return low
    }
    const from = lower == null ? 0 : offset(lower, !includeLower)
    const end = upper == null ? labels.length : offset(upper, includeUpper)
    const result: K[] = []
    for (let i = from; i < end; i++) {
      for (const key of this.buckets.get(labels[i])!) {
        result.push(this.keySpace.decode<K>(key))
        this.check()
      }
    }
    return Object.freeze(result)
  }

  // A repair can insert before deleting. Charge the final committed image.
  prepare (bytes: number): void {
    if (bytes > this.budget) this.close(new ViewCapacityError('View index byte limit exceeded'))
    else this.bytes = bytes
  }

  change (key: KeyIdentity, before?: Buffer, after?: Buffer): void {
    if (before) {
      const label = before.toString('latin1')
      const bucket = this.buckets.get(label)!
      bucket.delete(key)
      if (bucket.size === 0) {
        this.buckets.delete(label)
        this.directory = undefined
      }
    }
    if (after) this.add(key, after)
  }

  private add (key: KeyIdentity, value: Buffer): void {
    const label = value.toString('latin1')
    let bucket = this.buckets.get(label)
    if (!bucket) {
      this.directory = undefined
      bucket = new Set()
      this.buckets.set(label, bucket)
    }
    bucket.add(key)
  }
}

type Scalar = string | number | bigint

function scalar (value: unknown): Scalar {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value
  throw new TypeError('Ordered lookup requires string, number or bigint projections')
}

function compare (left: Scalar, right: Scalar): number {
  if (typeof left !== typeof right) throw new TypeError('Ordered lookup requires one scalar type')
  if (Number.isNaN(left)) return Number.isNaN(right) ? 0 : -1
  if (Number.isNaN(right)) return 1
  return left < right ? -1 : left > right ? 1 : 0
}
