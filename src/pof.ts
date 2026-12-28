/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { TextDecoder } from 'node:util'
import type { util } from './util'

/**
 * Internal POF wire values. The declared type determines the representation, even
 * for 0, 1 and empty containers. Do not infer widths from JS numbers or coerce
 * bigint, Decimal or Date to number. Keep decimal widths and scales even when
 * the same numeric value would fit a smaller format.
 */
export type PofValue =
  | { type: 'null' }
  | { type: 'Boolean', value: boolean }
  | { type: 'Short' | 'Integer' | 'Float' | 'Double' | 'Octet', value: number }
  | { type: 'Decimal32' | 'Decimal64' | 'Decimal128', unscaled: bigint, scale: number }
  | { type: 'Long', value: bigint }
  | { type: 'String', value: string }
  | { type: 'Char', value: string }
  | { type: 'Binary' | 'byte[]', value: Uint8Array }
  | { type: 'RawArray', width: 4 | 8, value: Uint8Array }
  | { type: 'int[]', value: number[] }
  | { type: 'List' | 'Object[]', value: PofValue[] }
  | { type: 'Map', value: [PofValue, PofValue][] }
  | { type: 'UserType', typeId: number, version: number, fields: [number, PofValue][] }
  | { type: 'Compact', value: boolean | number | '' | [] }

// Coherence PofConstants. Positive IDs (and zero) introduce sparse user types.
const enum Tag {
  Short = -1, Integer = -2, Long = -3, Float = -5, Double = -6,
  Decimal32 = -8, Decimal64 = -9, Decimal128 = -10,
  Boolean = -11, Octet = -12, Binary = -13, Char = -14, String = -15,
  List = -22, Array = -24, UniformArray = -25, Map = -28,
  False = -33, True = -34, EmptyString = -35, EmptyCollection = -36, Null = -37,
  PositiveInfinity = -38, NegativeInfinity = -39, NaN = -40,
  MinusOne = -41, Zero = -42, TwentyTwo = -64
}

/** Scalar result hints understood by the Java PofExtractor. */
export const extractionTypes = Object.freeze({
  Short: Tag.Short, Integer: Tag.Integer, Long: Tag.Long, Float: Tag.Float, Double: Tag.Double,
  Boolean: Tag.Boolean, Octet: Tag.Octet, Binary: Tag.Binary, String: Tag.String
})

const FMT_EXT = 0x15
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const zero = BigInt(0)
const seven = BigInt(7)

export interface PofLimits {
  maxBytes: number
  maxElements: number
  maxDepth: number
}

export const defaultPofLimits: Readonly<PofLimits> = Object.freeze({ maxBytes: 4 * 1024 * 1024, maxElements: 100000, maxDepth: 64 })

/** One budget per root, shared by all nested containers. */
class Budget {
  private remaining: number

  constructor (protected readonly limits: PofLimits) {
    this.remaining = limits.maxElements
  }

  protected count (n: number): void {
    if (!Number.isSafeInteger(n) || n < 0 || n > this.remaining) {
      throw new RangeError('Invalid or excessive POF element count')
    }
    this.remaining -= n
  }

  protected checkDepth (depth: number): void {
    if (depth > this.limits.maxDepth) {
      throw new RangeError('POF nesting limit exceeded')
    }
  }
}

// PofBufferReader reserves Integer.MAX_VALUE as the end-of-properties marker.
export const maxPropertyIndex = 0x7ffffffe

function checkIndex (n: number, previous?: number): void {
  const max = previous === undefined ? 0x7fffffff : maxPropertyIndex
  if (!Number.isInteger(n) || n <= (previous ?? -1) || n > max) {
    throw new RangeError('Invalid POF type ID, version or property index')
  }
}

function compactTag (value: boolean | number | '' | []): number {
  if (typeof value === 'boolean') return value ? Tag.True : Tag.False
  if (value === '') return Tag.EmptyString
  if (Array.isArray(value) && value.length === 0) return Tag.EmptyCollection
  if (value === Infinity) return Tag.PositiveInfinity
  if (value === -Infinity) return Tag.NegativeInfinity
  if (Number.isNaN(value)) return Tag.NaN
  if (typeof value === 'number' && Number.isInteger(value) && value >= -1 && value <= 22) {
    return Tag.Zero - value
  }
  throw new RangeError('Unsupported POF compact constant')
}

type DecimalNode = Extract<PofValue, { unscaled: bigint }>
const decimalFormats = {
  Decimal32: { tag: Tag.Decimal32, limit: BigInt(1e7), maximum: 96 },
  Decimal64: { tag: Tag.Decimal64, limit: BigInt('1' + '0'.repeat(16)), maximum: 384 },
  Decimal128: { tag: Tag.Decimal128, limit: BigInt('1' + '0'.repeat(34)), maximum: 6144 }
}

function checkedDecimal (value: DecimalNode): DecimalNode {
  const { limit, maximum } = decimalFormats[value.type]
  const { unscaled, scale } = value
  if (typeof unscaled !== 'bigint' || unscaled <= -limit || unscaled >= limit ||
      !Number.isInteger(scale) || scale < 1 - maximum || scale > maximum) {
    throw new RangeError('Invalid POF decimal precision or scale')
  }
  return value
}

class Writer extends Budget {
  private buffer = Buffer.alloc(0)
  private offset = 0

  write (root: PofValue, framed: boolean): Buffer {
    if (framed) this.byte(FMT_EXT)
    this.value(root, 0)
    return this.buffer.subarray(0, this.offset)
  }

  private reserve (n: number): number {
    const start = this.offset
    const end = start + n
    if (end > this.limits.maxBytes) throw new RangeError('POF byte limit exceeded')
    if (end > this.buffer.length) {
      const capacity = Math.min(this.limits.maxBytes, Math.max(64, end, this.buffer.length * 2))
      const next = Buffer.alloc(capacity)
      this.buffer.copy(next, 0, 0, start)
      this.buffer = next
    }
    this.offset = end
    return start
  }

  private byte (value: number): void {
    const at = this.reserve(1)
    this.buffer[at] = value
  }

  // The first byte has a sign bit and six data bits. Negative values encode
  // the one's complement. JS bitwise operators on numbers would truncate Long.
  private packed (n: number | bigint, width = 32): void {
    if (typeof n !== 'bigint' && !Number.isSafeInteger(n)) throw new RangeError('Expected POF integer')
    const signed = BigInt(n)
    if (BigInt.asIntN(width, signed) !== signed) throw new RangeError('POF integer overflow')
    let bits = signed < zero ? ~signed : signed
    let first = signed < zero ? 0x40 : 0
    first |= Number(bits & BigInt(0x3f))
    bits >>= BigInt(6)
    this.byte(first | (bits ? 0x80 : 0))
    while (bits) {
      const part = Number(bits & BigInt(0x7f))
      bits >>= seven
      this.byte(part | (bits ? 0x80 : 0))
    }
  }

  private integer (tag: Tag.Short | Tag.Integer | Tag.Long, value: number | bigint): void {
    if (tag === Tag.Long) {
      if (typeof value !== 'bigint') throw new TypeError('POF Long requires bigint')
      this.packed(tag)
      return this.packed(value, 64)
    }
    if (typeof value !== 'number') throw new TypeError('Expected a number')
    this.packed(tag)
    this.packed(value, tag === Tag.Short ? 16 : 32)
  }

  private floatingPoint (tag: Tag.Float | Tag.Double, value: number): void {
    const single = tag === Tag.Float
    if (typeof value !== 'number' || (single && !Object.is(Math.fround(value), value))) {
      throw new RangeError('Value cannot be represented at the declared POF precision')
    }
    this.packed(tag)
    const at = this.reserve(single ? 4 : 8)
    if (single) this.buffer.writeFloatBE(value, at)
    else this.buffer.writeDoubleBE(value, at)
  }

  private character (value: string): void {
    if (typeof value !== 'string' || value.length !== 1 || /[\uD800-\uDFFF]/u.test(value)) {
      throw new TypeError('Invalid POF Char')
    }
    this.packed(Tag.Char)
    for (const b of Buffer.from(value)) this.byte(b)
  }

  private string (value: string): void {
    if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value)) throw new TypeError('Invalid POF string')
    this.packed(Tag.String)
    const n = Buffer.byteLength(value)
    this.packed(n)
    const at = this.reserve(n)
    this.buffer.write(value, at, n, 'utf8')
  }

  private octets (type: 'Binary' | 'byte[]' | 'RawArray', value: Uint8Array, width = 1): void {
    if (!(value instanceof Uint8Array)) throw new TypeError('Expected POF octets')
    if (type === 'Binary') this.packed(Tag.Binary)
    else {
      this.packed(Tag.UniformArray)
      this.packed(Tag.Octet)
    }
    const count = value.length / width
    if (type === 'RawArray') this.count(count)
    this.packed(count)
    const at = this.reserve(value.length)
    this.buffer.set(value, at)
  }

  private userType (v: Extract<PofValue, { type: 'UserType' }>, depth: number): void {
    checkIndex(v.typeId)
    checkIndex(v.version)
    this.count(v.fields.length)
    this.packed(v.typeId)
    this.packed(v.version)
    let last = -1
    for (const [index, field] of v.fields) {
      checkIndex(index, last)
      this.packed(index)
      this.value(field, depth + 1)
      last = index
    }
    this.packed(-1)
  }

  private value (v: PofValue, depth: number): void {
    this.checkDepth(depth)
    switch (v.type) {
      case 'null': return this.packed(Tag.Null)
      case 'Compact': return this.packed(compactTag(v.value))
      case 'Boolean':
        if (typeof v.value !== 'boolean') throw new TypeError('Expected POF Boolean')
        this.packed(Tag.Boolean)
        return this.byte(v.value ? 1 : 0)
      case 'Octet':
        if (!Number.isInteger(v.value) || v.value < 0 || v.value > 255) throw new RangeError('Invalid POF octet')
        this.packed(Tag.Octet)
        return this.byte(v.value)
      case 'Short': return this.integer(Tag.Short, v.value)
      case 'Integer': return this.integer(Tag.Integer, v.value)
      case 'Long': return this.integer(Tag.Long, v.value)
      case 'Float': return this.floatingPoint(Tag.Float, v.value)
      case 'Double': return this.floatingPoint(Tag.Double, v.value)
      case 'Decimal32': case 'Decimal64': case 'Decimal128':
        checkedDecimal(v)
        this.packed(decimalFormats[v.type].tag)
        this.packed(v.unscaled, 128)
        return this.packed(v.scale)
      case 'String': return this.string(v.value)
      case 'Char': return this.character(v.value)
      case 'RawArray': return this.octets(v.type, v.value, v.width)
      case 'Binary':
      case 'byte[]': return this.octets(v.type, v.value)
      case 'int[]':
        this.count(v.value.length)
        this.packed(Tag.UniformArray)
        this.packed(Tag.Integer)
        this.packed(v.value.length)
        for (const n of v.value) this.packed(n)
        return
      case 'Object[]':
      case 'List':
        this.count(v.value.length)
        this.packed(v.type === 'List' ? Tag.List : Tag.Array)
        this.packed(v.value.length)
        for (const item of v.value) this.value(item, depth + 1)
        return
      case 'Map':
        this.count(v.value.length * 2)
        this.packed(Tag.Map)
        this.packed(v.value.length)
        for (const [key, item] of v.value) {
          this.value(key, depth + 1)
          this.value(item, depth + 1)
        }
        return
      case 'UserType': return this.userType(v, depth)
      default: throw new TypeError('Unsupported POF value')
    }
  }
}

class Reader extends Budget {
  private offset = 0
  private readonly buffer: Buffer

  constructor (input: Uint8Array, limits: PofLimits, private readonly resultKeys?: Map<PofValue, Uint8Array>) {
    super(limits)
    if (!(input instanceof Uint8Array)) throw new TypeError('Expected a POF byte sequence')
    if (input.byteLength > limits.maxBytes) throw new RangeError('POF byte limit exceeded')
    this.buffer = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  }

  read (framed: boolean, expected?: PofValue['type']): PofValue {
    if (framed && this.byte() !== FMT_EXT) throw new Error('Invalid POF framing marker')
    // A user type ID can itself be 0x15. Consume exactly one outer marker.
    const tag = this.int()
    if (expected && (tag >= 0) !== (expected === 'UserType')) {
      throw new Error('Invalid POF framing for declared root type ' + expected)
    }
    const root = this.value(tag, 0)
    if (expected && root.type !== expected) throw new Error('Unexpected POF root type')
    if (this.offset !== this.buffer.length) throw new Error('Trailing bytes after POF root')
    return root
  }

  private take (size: number): number {
    if (size < 0) throw new RangeError('Negative POF length')
    const at = this.offset
    if (size > this.buffer.length - at) throw new RangeError('Truncated POF input')
    this.offset += size
    return at
  }

  private byte (): number {
    return this.buffer[this.take(1)]
  }

  private packed (width: number): bigint {
    let b = this.byte()
    const negative = (b & 0x40) !== 0
    let n = BigInt(b & 0x3f)
    let shift = 6
    while (b & 0x80) {
      if (shift >= width - 1) throw new RangeError('POF integer overflow')
      b = this.byte()
      if (b === 0) throw new RangeError('Overlong POF integer')
      n |= BigInt(b & 0x7f) << BigInt(shift)
      shift += 7
    }
    if (negative) n = ~n
    if (BigInt.asIntN(width, n) !== n) throw new RangeError('POF integer overflow')
    return n
  }

  private int (): number {
    return Number(this.packed(32))
  }

  private bytes (): Buffer {
    const at = this.take(this.int())
    return this.buffer.subarray(at, this.offset)
  }

  private length (width = 1): number {
    const n = this.int()
    this.count(n * width)
    if (n * width > this.buffer.length - this.offset) throw new RangeError('Truncated POF container')
    return n
  }

  private decimal (type: DecimalNode['type']): DecimalNode {
    return checkedDecimal({ type, unscaled: this.packed(128), scale: this.int() })
  }

  private character (): string {
    const start = this.take(1)
    const lead = this.buffer[start]
    if (lead >= 0xf0) throw new RangeError('Invalid POF Char')
    if (lead >= 0x80) this.take(lead < 0xe0 ? 1 : 2)
    return utf8.decode(this.buffer.subarray(start, this.offset))
  }

  private uniformArray (): PofValue {
    const kind = this.int()
    if (kind === Tag.Octet) return { type: 'byte[]', value: Buffer.from(this.bytes()) }
    if (kind !== Tag.Integer) throw new Error('Unsupported POF array type')
    const n = this.length()
    const values: number[] = []
    for (let i = 0; i < n; i++) values.push(this.int())
    return { type: 'int[]', value: values }
  }

  // Java writes raw float[] and long[] with an octet tag but a word count.
  // Even an unbound PofFrame must consume the full payload at this boundary.
  private rawVector (typeId: number, version: number, depth: number): PofValue {
    this.checkDepth(depth + 1)
    this.count(1)
    if (version !== 0 || this.int() !== 0 || this.int() !== Tag.UniformArray || this.int() !== Tag.Octet) {
      throw new TypeError('Invalid raw POF vector')
    }
    const width = typeId === 930 ? 8 : 4
    const start = this.take(this.length() * width)
    const value = Buffer.from(this.buffer.subarray(start, this.offset))
    if (this.int() !== -1) throw new TypeError('Unexpected POF vector property')
    return { type: 'UserType', typeId, version, fields: [[0, { type: 'RawArray', width, value }]] }
  }

  private userType (typeId: number, depth: number): PofValue {
    const version = this.int()
    checkIndex(version)
    if (typeId === 930 || typeId === 935) return this.rawVector(typeId, version, depth)
    const fields: [number, PofValue][] = []
    let last = -1
    for (let index = this.int(); index !== -1; index = this.int()) {
      this.count(1)
      checkIndex(index, last)
      const start = this.offset
      const field = this.value(this.int(), depth + 1)
      fields.push([index, field])
      // SimpleQueryResult embeds a cache key without the external format marker.
      if (this.resultKeys && typeId === 936 && index === 0) {
        this.resultKeys.set(field, this.buffer.subarray(start, this.offset))
      }
      last = index
    }
    return { type: 'UserType', typeId, version, fields }
  }

  private value (tag: number, depth: number): PofValue {
    this.checkDepth(depth)
    switch (tag) {
      case Tag.Null: return { type: 'null' }
      case Tag.False:
      case Tag.True: return { type: 'Compact', value: tag === Tag.True }
      case Tag.EmptyString: return { type: 'Compact', value: '' }
      case Tag.EmptyCollection: return { type: 'Compact', value: [] }
      case Tag.PositiveInfinity: return { type: 'Compact', value: Infinity }
      case Tag.NegativeInfinity: return { type: 'Compact', value: -Infinity }
      case Tag.NaN: return { type: 'Compact', value: Number.NaN }
      case Tag.Boolean: {
        const b = this.byte()
        if (b > 1) throw new RangeError('Invalid POF Boolean')
        return { type: 'Boolean', value: b === 1 }
      }
      case Tag.Octet: return { type: 'Octet', value: this.byte() }
      case Tag.Short: return { type: 'Short', value: Number(this.packed(16)) }
      case Tag.Integer: return { type: 'Integer', value: this.int() }
      case Tag.Long: return { type: 'Long', value: this.packed(64) }
      case Tag.Float: return { type: 'Float', value: this.buffer.readFloatBE(this.take(4)) }
      case Tag.Double: return { type: 'Double', value: this.buffer.readDoubleBE(this.take(8)) }
      case Tag.Decimal32: return this.decimal('Decimal32')
      case Tag.Decimal64: return this.decimal('Decimal64')
      case Tag.Decimal128: return this.decimal('Decimal128')
      case Tag.String: return { type: 'String', value: utf8.decode(this.bytes()) }
      case Tag.Char: return { type: 'Char', value: this.character() }
      case Tag.Binary: return { type: 'Binary', value: Buffer.from(this.bytes()) }
      case Tag.UniformArray: return this.uniformArray()
      case Tag.Array:
      case Tag.List: {
        const n = this.length()
        const values: PofValue[] = []
        for (let i = 0; i < n; i++) values.push(this.value(this.int(), depth + 1))
        return { type: tag === Tag.List ? 'List' : 'Object[]', value: values }
      }
      case Tag.Map: {
        const n = this.length(2)
        const pairs: [PofValue, PofValue][] = []
        for (let i = 0; i < n; i++) {
          pairs.push([this.value(this.int(), depth + 1), this.value(this.int(), depth + 1)])
        }
        return { type: 'Map', value: pairs }
      }
      default:
        if (tag >= 0) return this.userType(tag, depth)
        if (tag >= Tag.TwentyTwo && tag <= Tag.MinusOne) return { type: 'Compact', value: Tag.Zero - tag }
        throw new Error('Unsupported POF type ' + tag)
    }
  }
}

/** Internal wire codec. Session format selection and application registration are separate. */
export class PofSerializer implements util.Serializer {
  readonly format = 'pof'
  private readonly limits: PofLimits

  constructor (limits: Partial<PofLimits> = {}) {
    this.limits = { ...defaultPofLimits, ...limits }
    for (const n of Object.values(this.limits)) {
      if (!Number.isSafeInteger(n) || n < 0 || n > 0x7fffffff) throw new RangeError('Invalid POF limit')
    }
    if (this.limits.maxDepth > 256) throw new RangeError('Invalid POF depth limit')
  }

  serialize (value: PofValue): Buffer {
    return new Writer(this.limits).write(value, true)
  }

  serializeRaw (value: PofValue): Buffer {
    return new Writer(this.limits).write(value, false)
  }

  deserialize (input: Uint8Array, expected?: PofValue['type'], resultKeys?: Map<PofValue, Uint8Array>): PofValue {
    return new Reader(input, this.limits, resultKeys).read(true, expected)
  }

  deserializeRaw (input: Uint8Array): PofValue {
    return new Reader(input, this.limits).read(false)
  }
}
