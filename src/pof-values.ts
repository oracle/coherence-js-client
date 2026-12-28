/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { defaultPofLimits, maxPropertyIndex } from './pof-limits'

/** @internal POF-only values must never become JSON objects by accident. */
export abstract class ExplicitValue {
  toJSON (): never {
    throw new TypeError('Explicit POF values require POF serialization')
  }
}

function integer (value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) throw new RangeError('Invalid POF integer')
}

/** A signed Java Short. Ordinary JS integers already represent Java Integer. */
export class Int16 extends ExplicitValue {
  readonly type = 'Short'
  constructor (readonly value: number) {
    super()
    integer(value, -32768, 32767)
    if (value === 0) this.value = 0
    Object.freeze(this)
  }
}

/** A single octet in the unsigned range 0 through 255. */
export class Octet extends ExplicitValue {
  readonly type = 'Octet'
  constructor (readonly value: number) {
    super()
    integer(value, 0, 255)
    if (value === 0) this.value = 0
    Object.freeze(this)
  }
}

/** Java Float. Round once to IEEE 754 binary32, preserving signed zero. */
export class Float32 extends ExplicitValue {
  readonly type = 'Float'
  readonly value: number

  constructor (value: number) {
    super()
    if (typeof value !== 'number') throw new TypeError('Expected a number')
    this.value = Math.fround(value)
    if (Number.isFinite(value) && !Number.isFinite(this.value)) throw new RangeError('POF Float overflow')
    Object.freeze(this)
  }
}

/** Force Java Double even for whole numbers such as 1. */
export class Float64 extends ExplicitValue {
  readonly type = 'Double'
  constructor (readonly value: number) {
    super()
    if (typeof value !== 'number') throw new TypeError('Expected a number')
    Object.freeze(this)
  }
}

/** A compact constant has no boxed numeric width. Never use one as a key. */
export class Compact extends ExplicitValue {
  readonly type = 'Compact'
  constructor (readonly value: boolean | number | '' | []) {
    super()
    if (Array.isArray(value) && !value.length) {
      this.value = []
      Object.freeze(this.value)
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) integer(value, -1, 22)
      if (value === 0) this.value = 0
    } else if (typeof value !== 'boolean' && value !== '') {
      throw new TypeError('Invalid compact POF constant')
    }
    Object.freeze(this)
  }
}

/** Unbound application data for pof.encode and pof.decode. No application code is loaded. */
export class UserType extends ExplicitValue {
  constructor (readonly typeId: number, readonly version: number,
               readonly fields: ReadonlyArray<readonly [number, unknown]>) {
    super()
    integer(typeId, 1000, 0x7fffffff)
    integer(version, 0, 0x7fffffff)
    this.fields = indexedEntries(fields, maxPropertyIndex)
    Object.freeze(this)
  }
}

/** POF int128. A bare bigint continues to encode a Java Long. */
export class BigInteger extends ExplicitValue {
  readonly type = 'BigInteger'

  constructor (readonly value: bigint) {
    super()
    if (typeof value !== 'bigint' || BigInt.asIntN(128, value) !== value) {
      throw new RangeError('Expected a signed 128-bit bigint')
    }
    Object.freeze(this)
  }
}

/** Java boolean[], distinct from a List of boxed Boolean values. */
export class BooleanArray extends ExplicitValue {
  readonly type = 'boolean[]'

  constructor (readonly value: readonly boolean[]) {
    super()
    if (!Array.isArray(value) || value.length > defaultPofLimits.maxElements) {
      throw new TypeError('Expected a bounded POF boolean array')
    }
    this.value = Object.freeze(Array.from(value, item => {
      if (typeof item !== 'boolean') throw new TypeError('Expected a POF boolean')
      return item
    }))
    Object.freeze(this)
  }
}

/** Java char[], one element per UTF-16 code unit, including unpaired surrogates. */
export class CharArray extends ExplicitValue {
  readonly type = 'char[]'

  constructor (readonly value: string) {
    super()
    if (typeof value !== 'string' || value.length > defaultPofLimits.maxElements) {
      throw new TypeError('Expected a bounded string of POF char units')
    }
    Object.freeze(this)
  }
}

/** @internal A standalone Character is one BMP scalar, unlike the units of a char[]. */
export function checkChar (value: string): void {
  if (typeof value !== 'string' || value.length !== 1 || /[\uD800-\uDFFF]/u.test(value)) {
    throw new TypeError('Invalid POF Char')
  }
}

/** A Java Character. A bare one-character string still encodes as String. */
export class Character extends ExplicitValue {
  readonly type = 'Char'

  constructor (readonly value: string) {
    super()
    checkChar(value)
    Object.freeze(this)
  }
}

/** A tagged Java Object[] with one value per position. Bare JS arrays remain Lists. */
export class ObjectArray<T = unknown> extends ExplicitValue {
  readonly type = 'Object[]'

  constructor (readonly values: readonly T[]) {
    super()
    if (!Array.isArray(values) || values.length > defaultPofLimits.maxElements) {
      throw new TypeError('Expected a bounded POF object array')
    }
    this.values = Object.freeze(Array.from(values, item => {
      if (item === undefined) throw new TypeError('Expected a POF array element or null')
      return item
    }))
    Object.freeze(this)
  }
}

type IndexedEntries<T> = ReadonlyArray<readonly [number, T]>

function indexedEntries<T> (fields: IndexedEntries<T>, maximum: number): IndexedEntries<T> {
  if (!Array.isArray(fields)) throw new TypeError('Expected indexed POF fields')
  if (fields.length > defaultPofLimits.maxElements) throw new RangeError('Excessive POF field count')
  let last = -1
  return Object.freeze(Array.from(fields, field => {
    if (!Array.isArray(field) || field.length !== 2 || field[1] === undefined) {
      throw new TypeError('Expected indexed POF field')
    }
    integer(field[0], last + 1, maximum)
    last = field[0]
    return Object.freeze([last, field[1]] as const)
  }))
}

/** Tagged sparse array. Missing positions are distinct from entries containing null. */
export class SparseArray<T = unknown> extends ExplicitValue {
  readonly type = 'SparseArray'

  constructor (readonly length: number, readonly entries: ReadonlyArray<readonly [number, T]>) {
    super()
    integer(length, 0, defaultPofLimits.maxElements)
    this.entries = indexedEntries(entries, length - 1)
    Object.freeze(this)
  }
}
