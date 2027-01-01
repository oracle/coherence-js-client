/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { checkNumber, JsonIntegerKey } from './json-key'
import { isUtf8 } from 'node:buffer'
import { isDeepStrictEqual } from 'node:util'
import { isProxy } from 'node:util/types'
import type { util } from './util'
import { PofDate, Time, Timestamp } from './pof-temporal'
import { BigInteger, BooleanArray, CharArray, ExplicitValue, Float32, Float64, Int16, Octet } from './pof-values'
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

  /** Decode once, retaining the validated identity alongside the caller's key. */
  read<K> (bytes: Uint8Array): [KeyIdentity, K] {
    const key = readKey(this.serializer, bytes) as K
    if (key == null) throw new Error('Missing key in gRPC entry')
    return [this.fromBytes(bytes, key), key]
  }

  /** JSON string escapes and whitespace can differ on the return trip. */
  fromBytes (bytes: Uint8Array, key: unknown = readKey(this.serializer, bytes)): KeyIdentity {
    if (this.serializer.format === 'pof') {
      checkPofKeyBytes(this.serializer, key, bytes)
      return this.wireIdentity(bytes)
    }
    if (this.serializer.format !== 'json') throw new TypeError('Unsupported key format ' + this.serializer.format)
    return this.wireIdentity(checkJsonKeyBytes(this.serializer, key, bytes))
  }

  decode<K> (identity: KeyIdentity): K {
    return deserializeKey(this.serializer, this.bytes(identity))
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
    if (this.serializer.format !== 'pof' && this.serializer.format !== 'json') throw new TypeError('Unsupported key format ' + this.serializer.format)
    return serializeKey(this.serializer, key)
  }
}

function readKey (serializer: util.Serializer, bytes: Uint8Array): unknown {
  if (serializer.format === 'json' && !isUtf8(bytes)) throw new TypeError('Invalid UTF-8 in JSON key prevents round-trip')
  return serializer.deserializeKey ? serializer.deserializeKey(bytes) : serializer.deserialize(bytes)
}

// A key must still address the same entry when it is handed back to a caller.
// Ordinary values can be read under a compatible but differently encoded schema.
export function deserializeKey<K> (serializer: util.Serializer, bytes: Uint8Array): K {
  const key = readKey(serializer, bytes) as K
  if (serializer.format === 'pof') checkPofKeyBytes(serializer, key, bytes)
  if (serializer.format === 'json' && key != null) checkJsonKeyBytes(serializer, key, bytes)
  return key
}

// Compare the original tokens, not a parsed object that may have lost duplicate
// fields, their order or a handler's discarded properties. Only normalize JSON
// whitespace and string escapes, including in nested keys.
export function normalizeJsonKeyBytes (bytes: Uint8Array): Buffer {
  const source = Buffer.from(bytes.buffer, bytes.byteOffset + 1, bytes.byteLength - 1).toString()
  const normalized = source.replace(/"(?:[^"\\]|\\.)*"|[ \n\r\t]+/g,
    token => token[0] === '"' ? JSON.stringify(JSON.parse(token)) : '')
  return Buffer.concat([bytes.subarray(0, 1), Buffer.from(normalized)])
}

function checkJsonKeyBytes (serializer: util.Serializer, key: unknown, bytes: Uint8Array): Buffer {
  const encoded = serializeKey(serializer, key)
  if (encoded.equals(bytes)) return encoded
  if (bytes[0] === encoded[0] && isUtf8(bytes) && normalizeJsonKeyBytes(bytes).equals(encoded)) return encoded
  throw new TypeError('JSON key does not round-trip to the original wire bytes')
}

export function checkPofKeyBytes (serializer: util.Serializer, key: unknown, bytes: Uint8Array, embedded = false): void {
  validatePofKey(key)
  const encoded = serializer.serialize(key)
  // An embedded QueryResult key has no external format marker.
  if (!(embedded ? encoded.subarray(1) : encoded).equals(bytes)) {
    throw new TypeError('POF key does not round-trip to the original wire bytes')
  }
}

export function serializeKey (serializer: util.Serializer, key: unknown): Buffer {
  if (serializer.format !== 'pof') return serializer.serializeKey ? serializer.serializeKey(key) : serializer.serialize(key)
  validatePofKey(key)
  const bytes = serializer.serialize(key)
  if (typeof key === 'object' && !(key instanceof Uint8Array || key instanceof ExplicitValue)) {
    checkKeyBinding(serializer, key, bytes)
  }
  return bytes
}

// Registered keys can lose application fields, or a factory can normalize a
// field so that the next write targets different bytes. Check both directions.
export function checkKeyBinding (serializer: util.Serializer, key: unknown, bytes: Buffer): void {
  const copy = deserializeKey(serializer, bytes)
  if (!isDeepStrictEqual(key, copy)) throw new TypeError('POF key binding does not round-trip the original key')
}

/** @internal The v0 client delegates key decoration to the proxy. */
export function validatePofKey (key: unknown): void {
  if (key == null) throw new TypeError('Missing POF key')
  if (key instanceof JsonIntegerKey) throw new TypeError('Use bigint for POF Long keys')
  // V8 can preserve a NaN payload that Java normalizes on re-encoding.
  const number = key instanceof Float32 || key instanceof Float64 ? key.value : key
  if (typeof number === 'number' && Number.isNaN(number)) {
    const bytes = Buffer.alloc(8)
    bytes.writeDoubleBE(number)
    if (bytes.readBigUInt64BE() !== BigInt('0x7ff8000000000000')) throw new TypeError('Noncanonical POF NaN key')
  }
  if (key instanceof PofDate || key instanceof Time || key instanceof Timestamp) {
    throw new TypeError('Unsupported temporal POF key')
  }
  if ((ArrayBuffer.isView(key) && !(key instanceof Uint8Array)) || key instanceof BooleanArray || key instanceof CharArray) {
    throw new TypeError('Unsupported POF array key')
  }
  // New explicit value types need independent key identity and routing checks.
  if (key instanceof ExplicitValue && !(key instanceof BigInteger || key instanceof Float32 ||
      key instanceof Float64 || key instanceof Int16 || key instanceof Octet)) {
    throw new TypeError('Unsupported POF key')
  }
  if (Array.isArray(key) || key instanceof Map) throw new TypeError('Unsupported POF key')
  if (key instanceof VectorValue) throw new TypeError('POF vectors and documents cannot be cache keys')
  if (typeof key === 'object' && ('getAssociatedKey' in key || 'getPartitionId' in key)) {
    throw new TypeError('Unsupported POF key routing')
  }
}

// Only admit lossless JSON data. In particular, do not sort properties, invoke
// getters/toJSON, silently omit fields, or alias binary data with a plain object.
export function validateJsonKey (value: unknown, handled: (object: object) => boolean, parents = new Set<object>()): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'bigint') return
  if (typeof value === 'number') return checkNumber(value)
  if (typeof value === 'string') return checkKeyString(value)
  if (typeof value !== 'object' || isProxy(value) || parents.has(value)) throw new TypeError('Unsupported JSON key')
  if (value instanceof JsonIntegerKey || handled(value)) return

  const array = Array.isArray(value)
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) {
    throw new TypeError('Unsupported JSON key prototype')
  }
  const keys = Reflect.ownKeys(value)
  if (array && keys.length !== value.length + 1) throw new TypeError('Unsupported JSON key array')
  parents.add(value)
  for (const [index, name] of keys.entries()) {
    if (array && name === 'length') continue
    const field = jsonKeyField(value, name, array ? index : undefined)
    validateJsonKey(field, handled, parents)
  }
  parents.delete(value)
}

function jsonKeyField (object: object, name: PropertyKey, index?: number): unknown {
  const field = Object.getOwnPropertyDescriptor(object, name)!
  if (typeof name !== 'string' || !field.enumerable || !('value' in field) ||
      name === '@class' || name === 'hasOwnProperty' || (index !== undefined && name !== String(index))) {
    throw new TypeError('Unsupported JSON key property')
  }
  checkKeyString(name)
  return field.value
}

function checkKeyString (value: string): void {
  if (/[\ud800-\udfff]/u.test(value)) throw new TypeError('Unpaired surrogate in JSON key')
}
