/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { KeyIdentity, KeySpace } from './key-identity'

/** @internal Keep decoded keys for iteration and index lookups by the complete wire key. */
export class WireKeyMap<K, V> implements Map<K, V> {
  readonly [Symbol.toStringTag] = 'Map'
  private readonly index = new Map<KeyIdentity, [K, V]>()

  constructor (private readonly space: KeySpace) {}

  get size (): number { return this.index.size }

  clear (): void { this.index.clear() }

  delete (key: K): boolean { return this.index.delete(this.space.fromKey(key)) }

  has (key: K): boolean { return this.index.has(this.space.fromKey(key)) }

  get (key: K): V | undefined { return this.index.get(this.space.fromKey(key))?.[1] }

  /** Exact match only. Unexpected event keys cannot alias a registered key on decoding. */
  getByBytes (bytes: Uint8Array): V | undefined {
    return this.index.get(this.space.wireIdentity(bytes))?.[1]
  }

  set (key: K, value: V): this {
    return this.store(this.space.fromKey(key), key, value)
  }

  /** A checked bulk response may omit keys, but must not overwrite an earlier row. */
  setFromBytes (bytes: Uint8Array, value: () => V, check?: { expected?: ReadonlySet<KeyIdentity> }): this {
    const [id, key] = this.space.read<K>(bytes)
    if (check) {
      if (this.index.has(id)) throw new Error('Duplicate key in bulk response')
      if (check.expected && !check.expected.has(id)) throw new Error('Unexpected key in bulk response')
    }
    return this.store(id, key, value())
  }

  private store (id: KeyIdentity, key: K, value: V): this {
    const existing = this.index.get(id)
    if (existing) existing[1] = value
    else this.index.set(id, [key, value])
    return this
  }

  forEach (fn: (value: V, key: K, map: Map<K, V>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.index.values()) fn.call(thisArg, value, key, this)
  }

  keys (): MapIterator<K> { return this.index.values().map(([key]) => key) }

  values (): MapIterator<V> { return this.index.values().map(([, value]) => value) }

  entries (): MapIterator<[K, V]> { return this.index.values().map(([key, value]) => [key, value]) }

  [Symbol.iterator] (): MapIterator<[K, V]> { return this.entries() }
}
