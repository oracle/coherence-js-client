/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { isUtf8 } from 'node:buffer'
import { isProxy } from 'node:util/types'
import type { util } from './util'
import { Compact, UserType } from './pof-values'
import { VectorValue } from './vectors'

/** @internal A lossless, immutable Map key. Native Map compares the whole string on hash collisions. */
export type KeyIdentity = string & { readonly keyIdentity: unique symbol }

/**
 * @internal Session owns one cache handle per name and format. A new handle gets a
 * fresh namespace even if the previous cache was released and reopened.
 */
export class KeySpace {
  private static nextId = BigInt(0)
  private readonly prefix = (++KeySpace.nextId).toString() + ':'

  constructor (private readonly serializer: util.Serializer) {}

  fromKey (key: unknown): KeyIdentity {
    return this.wireIdentity(this.encode(key))
  }

  /** JSON peers can spell the same string with escapes or UTF-8. Keep
   * numeric widths, compound keys and POF subject to exact wire identity. */
  fromBytes (bytes: Uint8Array, key: unknown = this.serializer.deserialize(bytes)): KeyIdentity {
    const encoded = this.encode(key)
    if (!encoded.equals(bytes) && !(this.serializer.format === 'json' && typeof key === 'string' &&
        bytes[0] === encoded[0] && isUtf8(bytes) && this.serializer.deserialize(bytes) === key)) {
      throw new TypeError('Key does not round-trip to the original wire bytes')
    }
    return this.wireIdentity(encoded)
  }

  decode<K> (identity: KeyIdentity): K {
    return this.serializer.deserialize(this.bytes(identity))
  }

  bytes (identity: KeyIdentity): Buffer {
    if (!identity.startsWith(this.prefix)) throw new TypeError('Key belongs to another cache')
    return Buffer.from(identity.slice(this.prefix.length), 'base64')
  }

  /** Lookup only. Populate the index with validated fromKey/fromBytes identities. */
  wireIdentity (bytes: Uint8Array): KeyIdentity {
    const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return (this.prefix + view.toString('base64')) as KeyIdentity
  }

  private encode (key: unknown): Buffer {
    if (key == null) throw new TypeError('Missing key')
    if (this.serializer.format === 'json') {
      validateJsonKey(key, new Set())
    } else if (this.serializer.format === 'pof') {
      validatePofKey(key)
    } else {
      throw new TypeError('Unsupported key format ' + this.serializer.format)
    }
    // PofContext enforces registered types, field order and numeric widths.
    return this.serializer.serialize(key)
  }
}

/** @internal The v0 client delegates key decoration to the proxy. */
export function validatePofKey (key: unknown): void {
  if (key == null) throw new TypeError('Missing POF key')
  if (key instanceof Compact || key instanceof UserType || key instanceof Int32Array ||
      Array.isArray(key) || key instanceof Map) throw new TypeError('Unsupported POF key')
  if (key instanceof VectorValue) throw new TypeError('POF vectors and documents cannot be cache keys')
  if (typeof key === 'object' && ('getAssociatedKey' in key || 'getPartitionId' in key)) {
    throw new TypeError('Unsupported POF key routing')
  }
}

// Only admit lossless JSON data. In particular, do not sort properties, invoke
// getters/toJSON, silently omit fields, or alias binary data with a plain object.
function validateJsonKey (value: unknown, parents: Set<object>): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'bigint') return
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))) return
  if (typeof value !== 'object' || isProxy(value) || parents.has(value)) throw new TypeError('Unsupported JSON key')

  const array = Array.isArray(value)
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) {
    throw new TypeError('Unsupported JSON key prototype')
  }
  const keys = Reflect.ownKeys(value)
  if (array && keys.length !== value.length + 1) throw new TypeError('Unsupported JSON key array')
  parents.add(value)
  for (const [index, name] of keys.entries()) {
    if (array && name === 'length') continue
    const field = Object.getOwnPropertyDescriptor(value, name)!
    if (typeof name !== 'string' || !field.enumerable || !('value' in field) ||
        name === '@class' || name === 'hasOwnProperty' || (array && name !== String(index))) {
      throw new TypeError('Unsupported JSON key property')
    }
    validateJsonKey(field.value, parents)
  }
  parents.delete(value)
}
