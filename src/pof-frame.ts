/*
 * Copyright (c) 2026, 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { NearCache, NearCacheOptions } from './near-cache'
import { defaultPofLimits, identityMarker, PofSerializer } from './pof'

const wire = new PofSerializer()

/**
 * An owned, externally framed POF value, as produced by Java's
 * ExternalizableHelper.toBinary. Validate one complete wire root without
 * looking up application types or invoking their constructors.
 */
export class PofFrame {
  readonly #bytes: Uint8Array

  constructor (bytes: Uint8Array) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected framed POF bytes')
    if (bytes.byteLength > defaultPofLimits.maxBytes) throw new RangeError('POF byte limit exceeded')
    this.#bytes = new Uint8Array(bytes)
    if (this.#bytes[1] === identityMarker) wire.deserializeGraph(this.#bytes)
    else wire.deserialize(this.#bytes)
  }

  /** Return an independent copy, including the external marker. */
  toBuffer (): Buffer {
    return Buffer.from(this.#bytes)
  }

  /** Read a nested indexed property as its own frame. An omitted leaf is
   * undefined. An explicit null is present. All parents must be records. */
  property (...path: number[]): PofFrame | undefined {
    const { value, end } = wire.locate(this.#bytes, path)
    if (value === end) return undefined
    return new PofFrame(Buffer.concat([this.#bytes.subarray(0, 1), this.#bytes.subarray(value, end)]))
  }

  /** Replace or insert a property, or omit it with undefined. The caller
   * chooses the exact wire width. The original frame stays unchanged. */
  withProperty (replacement: PofFrame | undefined, ...path: number[]): PofFrame {
    const { start, end } = wire.locate(this.#bytes, path)
    const parts = [this.#bytes.subarray(0, start)]
    if (replacement !== undefined) {
      if (!(replacement instanceof PofFrame) || replacement.#bytes[1] === identityMarker) {
        throw new TypeError('Expected a POF property without graph references')
      }
      // A property index is the payload of a packed int, without its tag.
      const index = wire.serializeRaw({ type: 'Integer', value: path[path.length - 1] }).subarray(1)
      if (this.#bytes.length - (end - start) + index.length + replacement.#bytes.length - 1 > defaultPofLimits.maxBytes) {
        throw new RangeError('POF byte limit exceeded')
      }
      parts.push(index, replacement.#bytes.subarray(1))
    } else if (start === end) return this
    parts.push(this.#bytes.subarray(end))
    // Recheck the combined depth, element count and byte budget.
    return new PofFrame(Buffer.concat(parts))
  }

  /** Prevent a JSON cache from silently storing an empty object. */
  toJSON (): never {
    throw new TypeError('Use a POF map with encoded() for a PofFrame')
  }
}

/** Value-only encoded access. Keys still use the session's typed bindings. */
export interface EncodedPofMap<K> {
  /** Open an independent read-only front for validated frames, including framed null. */
  near (options?: NearCacheOptions): Promise<NearCache<K, PofFrame>>
  /** A miss returns null. A stored POF null is a frame. */
  get (key: K): Promise<PofFrame | null>
  /** Missing keys are omitted. */
  getAll (keys: Iterable<K>): Promise<Map<K, PofFrame>>
  /** Return the previous frame, or null for an empty previous-value response. */
  set (key: K, value: PofFrame, ttl?: number): Promise<PofFrame | null>
  /** gRPC accepts only zero or omission for the cache default expiry. */
  setAll (entries: Map<K, PofFrame>, ttl?: 0): Promise<void>
}
