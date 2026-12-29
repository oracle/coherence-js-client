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
  /** Discard only this index. Safe to call repeatedly. */
  close (): void
}

/** @internal Bucket labels preserve each frame byte, including width tags.
 * The empty label denotes a present null projection. */
export class ProjectionIndex {
  private readonly buckets = new Map<string, Set<KeyIdentity>>()
  private bytes = 0
  private failure?: Error

  constructor (private readonly budget: number, private readonly keySpace: KeySpace,
               private readonly serializer: util.Serializer, private detach?: () => void) {}

  open<K, R> (image: ReadonlyMap<KeyIdentity, Buffer>, generation: number, bytes: number): ViewIndex<K, R> {
    this.prepare(bytes)
    this.check()
    for (const [key, value] of image) this.add(key, value)
    const index = this
    return Object.freeze({
      generation,
      get closed () { return !!index.failure },
      get residentBytes () { return index.bytes },
      keys: (value: R | null) => this.lookup<K>(value),
      close: () => this.close()
    })
  }

  close (reason = new Error('View index is closed')): void {
    if (this.failure) return
    this.failure = reason
    this.buckets.clear()
    this.bytes = 0
    this.detach?.()
    this.detach = undefined
  }

  private check (): void {
    if (this.failure) throw this.failure
  }

  private lookup<K> (value: unknown): readonly K[] {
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
      if (bucket.size === 0) this.buckets.delete(label)
    }
    if (after) this.add(key, after)
  }

  private add (key: KeyIdentity, value: Buffer): void {
    const label = value.toString('latin1')
    let bucket = this.buckets.get(label)
    if (!bucket) {
      bucket = new Set()
      this.buckets.set(label, bucket)
    }
    bucket.add(key)
  }
}
