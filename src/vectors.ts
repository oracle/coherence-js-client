/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { extractor } from './extractors'
import { defaultPofLimits } from './pof'

/** @internal Never silently store a JSON representation of a POF-only value. */
export abstract class VectorValue {
  toJSON (): never {
    throw new TypeError('Vector operations require a POF session')
  }
}

function checkSize (size: number, allowEmpty = false): void {
  if (size >= defaultPofLimits.maxElements || (!size && !allowEmpty)) {
    throw new RangeError('Invalid POF vector length')
  }
}

/** Finite components rounded to Java float precision. */
export class FloatVector extends VectorValue {
  readonly array: Float32Array

  constructor (components: readonly number[] | Float32Array) {
    super()
    if (!Array.isArray(components) && !(components instanceof Float32Array)) throw new TypeError('Expected float components')
    checkSize(components.length)
    this.array = Float32Array.from(components, x => {
      if (!Number.isFinite(x) || !Number.isFinite(Math.fround(x))) throw new RangeError('Invalid FloatVector component')
      return x
    })
  }
}

/** Signed Java bytes. A Uint8Array or Buffer supplies the exact byte pattern. */
export class ByteVector extends VectorValue {
  readonly array: Int8Array

  constructor (components: readonly number[] | Int8Array | Uint8Array) {
    super()
    if (!Array.isArray(components) && !(components instanceof Int8Array) && !(components instanceof Uint8Array)) {
      throw new TypeError('Expected byte components')
    }
    checkSize(components.length)
    this.array = Int8Array.from(components, x => {
      if (!(components instanceof Uint8Array) && (!Number.isInteger(x) || x < -128 || x > 127)) {
        throw new RangeError('Invalid ByteVector component')
      }
      return x
    })
  }
}

/** Java BitSet bytes, least significant byte first. High zero padding is discarded. */
export class BitVector extends VectorValue {
  readonly bits: Uint8Array

  constructor (bytes: Uint8Array) {
    super()
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected BitVector bytes')
    checkSize(Math.ceil(bytes.length / 8), true)
    let n = bytes.length
    while (n && !bytes[n - 1]) n--
    this.bits = new Uint8Array(bytes.subarray(0, n))
  }
}

export type Vector = FloatVector | ByteVector | BitVector

/** Classic CE DocumentChunk, version zero. */
export class DocumentChunk extends VectorValue {
  constructor (readonly text: string, readonly metadata: Readonly<Record<string, unknown>> = {},
               readonly vector: FloatVector | null = null) {
    super()
    if (typeof text !== 'string' || (vector !== null && !(vector instanceof FloatVector))) {
      throw new TypeError('Expected document text and an optional FloatVector')
    }
    if (!metadata || typeof metadata !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(metadata))) {
      throw new TypeError('Expected string-keyed document metadata')
    }
    if (Reflect.ownKeys(metadata).length !== Object.keys(metadata).length) {
      throw new TypeError('Expected enumerable string metadata keys')
    }
    this.metadata = Object.freeze({ ...metadata })
    Object.freeze(this)
  }
}

/** One server-ranked similarity search result. */
export class QueryResult<K, V> {
  constructor (readonly distance: number, readonly key: K, readonly value: V | null) {}
}

/** Approximate nearest-neighbor index for cache.addIndex and cache.removeIndex. */
export class BinaryQuantIndex {
  constructor (readonly extractor: string | extractor.ValueExtractor, readonly oversamplingFactor = 3) {}

  toJSON (): never {
    throw new TypeError('BinaryQuantIndex requires a POF session')
  }
}
