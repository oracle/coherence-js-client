/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { endianness } from 'node:os'
import { TextDecoder } from 'node:util'
import { defaultPofLimits, maxPropertyIndex, PofLimits } from './pof-limits'
import { PofDate, Time, Timestamp, checkClock } from './pof-temporal'
import type { util } from './util'

export { defaultPofLimits, maxPropertyIndex, PofLimits } from './pof-limits'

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
  | { type: 'Long' | 'BigInteger', value: bigint }
  | PofDate | Time | Timestamp
  | { type: 'Interval', tag: Tag.YearMonth | Tag.TimeInterval | Tag.DayTime, parts: number[] }
  | { type: 'String', value: string }
  | { type: 'Char', value: string }
  | { type: 'Binary' | 'byte[]', value: Uint8Array }
  | { type: 'RawArray', width: 4 | 8, value: Uint8Array }
  | { type: 'boolean[]', value: readonly boolean[] }
  | { type: 'char[]', value: string }
  | { type: 'short[]' | 'int[]', value: readonly number[] }
  | { type: 'long[]', value: readonly bigint[] }
  | { type: 'float[]', value: Float32Array }
  | { type: 'double[]', value: Float64Array }
  | { type: 'SparseArray', size: number, fields: [number, PofValue][] }
  | { type: 'List' | 'Object[]', value: PofValue[] }
  | { type: 'Map', value: [PofValue, PofValue][] }
  | { type: 'UserType', typeId: number, version: number, fields: [number, PofValue][] }
  | { type: 'Compact', value: boolean | number | '' | [] }

// Coherence PofConstants. Positive IDs (and zero) introduce sparse user types.
const enum Tag {
  Short = -1, Integer = -2, Long = -3, BigInteger = -4, Float = -5, Double = -6,
  Decimal32 = -8, Decimal64 = -9, Decimal128 = -10,
  Boolean = -11, Octet = -12, Binary = -13, Char = -14, String = -15,
  Date = -16, YearMonth = -17, Time = -18, TimeInterval = -19, Timestamp = -20, DayTime = -21,
  List = -22, Array = -24, UniformArray = -25, SparseArray = -26, Map = -28,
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

// Uniform floats are untagged big-endian words. Swap only owned buffers,
// preserving the original bits even for a NaN in an unread future property.
function swapWords (data: Buffer, width: number): void {
  if (endianness() === 'LE') {
    if (width === 4) data.swap32()
    else data.swap64()
  }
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

  private arrayHeader (tag: Tag, length: number): void {
    this.count(length)
    this.packed(Tag.UniformArray)
    this.packed(tag)
    this.packed(length)
  }

  private integers (type: 'short[]' | 'int[]' | 'long[]', values: readonly number[] | readonly bigint[]): void {
    const [tag, width] = { 'short[]': [Tag.Short, 16], 'int[]': [Tag.Integer, 32], 'long[]': [Tag.Long, 64] }[type]
    this.arrayHeader(tag, values.length)
    for (const n of values) this.packed(n, width)
  }

  private floats (value: Float32Array | Float64Array): void {
    this.arrayHeader(value instanceof Float32Array ? Tag.Float : Tag.Double, value.length)
    const start = this.reserve(value.byteLength)
    this.buffer.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength), start)
    swapWords(this.buffer.subarray(start, this.offset), value.BYTES_PER_ELEMENT)
  }

  private chars (value: string): void {
    this.arrayHeader(Tag.Char, value.length)
    // POF char[] encodes each UTF-16 unit, even within a surrogate pair.
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i)
      if (code < 128) {
        this.byte(code)
      } else {
        if (code >= 2048) this.byte(0xe0 | (code >> 12))
        this.byte((code < 2048 ? 0xc0 : 0x80) | ((code >> 6) & 63))
        this.byte(0x80 | (code & 63))
      }
    }
  }

  private date (date: PofDate): void {
    this.packed(date.year)
    this.packed(date.month)
    this.packed(date.day)
  }

  private time (time: Time): void {
    const { hour, minute, second, nanos, zone } = time
    this.packed(hour)
    this.packed(minute)
    this.packed(second)
    this.packed(nanos % 1000000 === 0 ? nanos / 1000000 : -nanos)
    if (zone === null) return this.byte(0)
    if (zone === 'UTC') return this.byte(1)
    this.byte(2)
    this.packed(zone.hours)
    this.packed(zone.minutes)
  }

  private userType (v: Extract<PofValue, { type: 'UserType' }>, depth: number): void {
    checkIndex(v.typeId)
    checkIndex(v.version)
    this.count(v.fields.length)
    this.packed(v.typeId)
    this.packed(v.version)
    this.fields(v.fields, depth)
  }

  private fields (fields: [number, PofValue][], depth: number, size = 0x7fffffff): void {
    let last = -1
    for (const [index, field] of fields) {
      checkIndex(index, last)
      if (index >= size) throw new RangeError('Invalid sparse POF index')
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
      case 'BigInteger':
        this.packed(Tag.BigInteger)
        return this.packed(v.value, 128)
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
      case 'Date':
        this.packed(Tag.Date)
        return this.date(v)
      case 'Time':
        this.packed(Tag.Time)
        return this.time(v)
      case 'Timestamp':
        this.packed(Tag.Timestamp)
        this.date(v.date)
        return this.time(v.time)
      case 'Interval':
        this.packed(v.tag)
        for (const part of v.parts) this.packed(part)
        return
      case 'SparseArray':
        this.count(v.size)
        this.packed(Tag.SparseArray)
        this.packed(v.size)
        return this.fields(v.fields, depth, v.size)
      case 'boolean[]':
        this.arrayHeader(Tag.Boolean, v.value.length)
        for (const b of v.value) this.byte(b ? 1 : 0)
        return
      case 'char[]': return this.chars(v.value)
      case 'short[]': case 'int[]': case 'long[]':
        return this.integers(v.type, v.value)
      case 'float[]': case 'double[]': return this.floats(v.value)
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

  private boolean (): boolean {
    const b = this.byte()
    if (b > 1) throw new RangeError('Invalid POF Boolean')
    return b === 1
  }

  private charUnit (): string {
    const start = this.offset
    // The UTF-8 decoder rejects surrogate units. Only char[] can contain them.
    if (this.buffer[start] === 0xed && this.buffer[start + 1] >= 0xa0 && this.buffer[start + 1] <= 0xbf) {
      this.take(3)
      const last = this.buffer[start + 2]
      if ((last & 0xc0) !== 0x80) throw new RangeError('Invalid POF char unit')
      return String.fromCharCode(0xd000 | ((this.buffer[start + 1] & 63) << 6) | (last & 63))
    }
    return this.character()
  }

  private floats (kind: Tag.Float | Tag.Double, length: number): PofValue {
    const width = kind === Tag.Float ? 4 : 8
    const start = this.take(length * width)
    const buffer = Uint8Array.from(this.buffer.subarray(start, this.offset)).buffer
    swapWords(Buffer.from(buffer), width)
    return kind === Tag.Float ? { type: 'float[]', value: new Float32Array(buffer) }
      : { type: 'double[]', value: new Float64Array(buffer) }
  }

  private uniformArray (): PofValue {
    const kind = this.int()
    if (kind === Tag.Octet) return { type: 'byte[]', value: Buffer.from(this.bytes()) }
    const length = this.length()
    switch (kind) {
      case Tag.Boolean: return { type: 'boolean[]', value: Array.from({ length }, () => this.boolean()) }
      case Tag.Char: return { type: 'char[]', value: Array.from({ length }, () => this.charUnit()).join('') }
      case Tag.Short: return { type: 'short[]', value: Array.from({ length }, () => Number(this.packed(16))) }
      case Tag.Integer: return { type: 'int[]', value: Array.from({ length }, () => this.int()) }
      case Tag.Long: return { type: 'long[]', value: Array.from({ length }, () => this.packed(64)) }
      case Tag.Float: case Tag.Double: return this.floats(kind, length)
      default: throw new Error('Unsupported POF array type')
    }
  }

  private date (): PofDate {
    return new PofDate(this.int(), this.int(), this.int())
  }

  private time (): Time {
    const hour = this.int()
    const minute = this.int()
    const second = this.int()
    const fraction = this.int()
    const nanos = fraction < 0 ? -fraction : fraction * 1000000
    const zone = this.byte()
    if (zone > 2) throw new RangeError('Invalid POF time zone')
    if (zone === 2) return new Time(hour, minute, second, nanos, { hours: this.int(), minutes: this.int() })
    return new Time(hour, minute, second, nanos, zone === 1 ? 'UTC' : null)
  }

  // Intervals use raw nanoseconds. Only the first nonzero duration component
  // may be negative. Preserve the original packed fields for opaque forwarding.
  private interval (tag: Tag.YearMonth | Tag.TimeInterval | Tag.DayTime): PofValue {
    if (tag === Tag.YearMonth) {
      const parts = [this.int(), this.int()]
      if (!parts[0] && Math.abs(parts[1]) > 11) throw new RangeError('Invalid POF month interval')
      return { type: 'Interval', tag, parts }
    }
    const parts = tag === Tag.DayTime ? [this.int()] : []
    const clock: [number, number, number, number] = [this.int(), this.int(), this.int(), this.int()]
    parts.push(...clock)
    const first = clock.findIndex(n => n !== 0)
    if ((tag === Tag.TimeInterval || parts[0] === 0) && first >= 0) clock[first] = Math.abs(clock[first])
    checkClock(...clock)
    return { type: 'Interval', tag, parts }
  }

  private sparse (depth: number): PofValue {
    const size = this.int()
    this.count(size)
    const fields: [number, PofValue][] = []
    let last = -1
    for (let i = this.int(); i !== -1; i = this.int()) {
      if (i <= last || i >= size) throw new RangeError('Invalid sparse POF index')
      fields.push([i, this.value(this.int(), depth + 1)])
      last = i
    }
    return { type: 'SparseArray', size, fields }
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
      case Tag.Boolean: return { type: 'Boolean', value: this.boolean() }
      case Tag.BigInteger: return { type: 'BigInteger', value: this.packed(128) }
      case Tag.Date: return this.date()
      case Tag.Time: return this.time()
      case Tag.Timestamp: return new Timestamp(this.date(), this.time())
      case Tag.YearMonth: case Tag.TimeInterval: case Tag.DayTime: return this.interval(tag)
      case Tag.SparseArray: return this.sparse(depth)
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
