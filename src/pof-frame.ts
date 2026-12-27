/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { NearCache, NearCacheOptions } from './near-cache'
import { defaultPofLimits, PofSerializer } from './pof'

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
    wire.deserialize(this.#bytes)
  }

  /** Return an independent copy, including the external marker. */
  toBuffer (): Buffer {
    return Buffer.from(this.#bytes)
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
  setAll (entries: Map<K, PofFrame>): Promise<void>
}
