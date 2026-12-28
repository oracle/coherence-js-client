/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import Decimal from 'decimal.js'
import { ExplicitValue } from './pof-values'

/** Exact server decimal, including the original Java BigDecimal scale and unscaled integer. */
export type PofDecimal = Decimal & { readonly scale: number, readonly unscaled: bigint }

// Application-level decimal.js configuration must not clamp a valid POF exponent.
const ResultDecimal = Decimal.clone({ defaults: true })

/** @internal */
export function decimalResult (unscaled: bigint, scale: number): PofDecimal {
  // Construct from the coefficient and exponent directly, without rounded arithmetic.
  const decimal = new ResultDecimal(unscaled.toString() + 'e' + (-scale))
  return Object.defineProperties(decimal, { scale: { value: scale }, unscaled: { value: unscaled } }) as PofDecimal
}

/** Available decimal widths in a POF BigDecimal. */
export type DecimalBits = 32 | 64 | 128

/** @internal */
export const decimalBits = Object.freeze({ Decimal32: 32, Decimal64: 64, Decimal128: 128 } as const)

const formats = [
  { bits: 32, limit: BigInt(1e7), maximum: 96 },
  { bits: 64, limit: BigInt('1' + '0'.repeat(16)), maximum: 384 },
  { bits: 128, limit: BigInt('1' + '0'.repeat(34)), maximum: 6144 }
] as const

/** @internal Select the narrowest exact POF representation unless a width is specified. */
export function decimalWidth (unscaled: bigint, scale: number, bits?: DecimalBits): DecimalBits {
  if (typeof unscaled !== 'bigint' || !Number.isInteger(scale)) throw new TypeError('Invalid POF decimal')
  for (const format of formats) {
    if (bits !== undefined && format.bits !== bits) continue
    if (unscaled > -format.limit && unscaled < format.limit && scale >= 1 - format.maximum && scale <= format.maximum) {
      return format.bits
    }
  }
  throw new RangeError('Invalid POF decimal precision or scale')
}

/** Exact Java BigDecimal. Its value is unscaled times ten raised to the negative scale. */
export class BigDecimal extends ExplicitValue {
  readonly bits: DecimalBits

  constructor (readonly unscaled: bigint, readonly scale: number, bits?: DecimalBits) {
    super()
    this.bits = decimalWidth(unscaled, scale, bits)
    Object.freeze(this)
  }

  /** Returns a fresh decimal.js value with the original coefficient and scale. */
  toDecimal (): PofDecimal {
    return decimalResult(this.unscaled, this.scale)
  }
}
