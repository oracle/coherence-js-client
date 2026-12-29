/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

/**
 * A bare JSON integer outside the safe Number range. A plain bigint uses
 * Coherence's tagged math.BigInt representation and addresses a different key.
 */
export class JsonIntegerKey {
  constructor (readonly value: bigint) {
    if (typeof value !== 'bigint' || Number.isSafeInteger(Number(value)) ||
        value < -(BigInt(1) << BigInt(63)) || value >= (BigInt(1) << BigInt(64))) {
      throw new RangeError('Expected a signed or unsigned 64-bit integer outside the safe Number range')
    }
    Object.freeze(this)
  }

  toString (): string { return this.value.toString() }

  /** @internal Node 22 and later preserve a validated integer token. */
  toJSON (): unknown {
    return (JSON as JSON & { rawJSON (value: string): unknown }).rawJSON(this.value.toString())
  }
}

export function checkNumber (value: unknown): void {
  if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    throw new TypeError('Lossy JSON numeric key. Use JsonIntegerKey for large integers')
  }
}

// Recover the digits directly from the source token. Even a float that
// stringifies back to the original spelling can have lost integer precision.
export function reviveKeyNumber (value: number, source?: string): number | JsonIntegerKey {
  if (source && /^-?\d+$/.test(source) && !Number.isSafeInteger(value)) {
    if (source.length > 20) throw new RangeError('Oversize JSON integer key')
    return new JsonIntegerKey(BigInt(source))
  }
  checkNumber(value)
  if (source !== JSON.stringify(value)) throw new TypeError('JSON number key does not round-trip')
  return value
}
