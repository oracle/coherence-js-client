/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { endianness } from 'node:os'
import { TextDecoder } from 'node:util'
import { defaultPofLimits, maxPropertyIndex, PofLimits } from './pof-limits'
import { decimalBits, decimalWidth } from './pof-decimal'
import { Tag, checkArrayType, checkUniformType, uniformTags, uniformType, UniformArrayType, UniformType } from './pof-tags'
import { checkChar } from './pof-values'
import { PofDate, Time, Timestamp, DayTimeInterval, TimeInterval, YearMonthInterval } from './pof-temporal'
import type { util } from './util'

export { extractionTypes } from './pof-tags'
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
  | YearMonthInterval | TimeInterval | DayTimeInterval
  | { type: 'String', value: string }
  | { type: 'Char', value: string }
  | { type: 'Binary', value: Uint8Array }
  | { type: 'byte[]', value: Uint8Array }
  | { type: 'RawArray', width: 4 | 8, value: Uint8Array }
  // Validated wire forms without an application representation. They may be
  // retained in unread properties, but never materialized as typed values.
  | { type: 'Opaque', tag: number, payload: Uint8Array }
  | { type: 'boolean[]', value: readonly boolean[] }
  | { type: 'char[]', value: string }
  | { type: 'short[]' | 'int[]', value: readonly number[] }
  | { type: 'long[]', value: readonly bigint[] }
  | { type: 'float[]', value: Float32Array }
  | { type: 'double[]', value: Float64Array }
  | { type: 'SparseArray', size: number, fields: [number, PofValue][], elementType?: UniformType }
  | { type: 'List', value: PofValue[] }
  | { type: 'Object[]', value: PofValue[], elementType?: UniformArrayType }
  | { type: 'UniformCollection', value: PofValue[], elementType: UniformType }
  | { type: 'UniformMap', value: [PofValue, PofValue][], keyType: UniformType, valueType?: UniformType }
  | { type: 'Map', value: [PofValue, PofValue][] }
  | { type: 'UserType', typeId: number, version: number, fields: [number, PofValue][] }
  | { type: 'Compact', value: boolean | number | '' | [] }

type Scalar = Extract<PofValue, { type: UniformType }>
type UniformMapNode = Extract<PofValue, { type: 'UniformMap' }>

// One declared key type per map. Compare binary contents, preserve signed
// zeros and treat all NaNs as equal, as Java Float/Double keys do.
const negativeZero = Symbol('negative zero')

function checkUniformKey (seen: Set<unknown>, key: PofValue, type: UniformType): void {
  if (key.type !== type) throw new TypeError('Expected uniform POF key of type ' + type)
  const value = key.value
  let id: unknown = value
  if (Object.is(value, -0)) id = negativeZero
  if (value instanceof Uint8Array) id = Buffer.from(value).toString('base64')
  if (seen.has(id)) throw new TypeError('Duplicate uniform POF map key')
  seen.add(id)
}

const FMT_EXT = 0x15
// Single packed byte encoding of T_IDENTITY (-31) after the frame marker.
export const identityMarker = 0x5e
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const zero = BigInt(0)
const seven = BigInt(7)

/** One budget per root, shared by all nested containers. */
class Budget {
  private remaining: number
  private deepest = 0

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
    this.deepest = Math.max(this.deepest, depth)
  }

  get usedElements (): number { return this.limits.maxElements - this.remaining }
  get usedDepth (): number { return this.deepest }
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
const decimalTags = { Decimal32: Tag.Decimal32, Decimal64: Tag.Decimal64, Decimal128: Tag.Decimal128 }

function checkedDecimal (value: DecimalNode): DecimalNode {
  decimalWidth(value.unscaled, value.scale, decimalBits[value.type])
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

type WireRecord = Extract<PofValue, { type: 'UserType' }>
type PropertySpan = { start: number, value: number, end: number }

class Writer extends Budget {
  private identities?: Map<WireRecord, number>

  graph (record: WireRecord): Buffer {
    this.identities = new Map()
    return this.write(record, true)
  }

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
      return this.packed(value, 64)
    }
    if (typeof value !== 'number') throw new TypeError('Expected a number')
    this.packed(value, tag === Tag.Short ? 16 : 32)
  }

  private floatingPoint (tag: Tag.Float | Tag.Double, value: number): void {
    const single = tag === Tag.Float
    if (typeof value !== 'number' || (single && !Object.is(Math.fround(value), value))) {
      throw new RangeError('Value cannot be represented at the declared POF precision')
    }
    const at = this.reserve(single ? 4 : 8)
    if (single) this.buffer.writeFloatBE(value, at)
    else this.buffer.writeDoubleBE(value, at)
  }

  private character (value: string): void {
    checkChar(value)
    for (const b of Buffer.from(value)) this.byte(b)
  }

  private string (value: string): void {
    if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value)) throw new TypeError('Invalid POF string')
    const n = Buffer.byteLength(value)
    this.packed(n)
    const at = this.reserve(n)
    this.buffer.write(value, at, n, 'utf8')
  }

  private octets (type: 'Binary' | 'byte[]' | 'RawArray', value: Uint8Array, width = 1): void {
    if (!(value instanceof Uint8Array)) throw new TypeError('Expected POF octets')
    if (type !== 'Binary') {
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

  private userType (v: WireRecord, depth: number): void {
    if (this.identities) {
      if (v.typeId < 1000) throw new TypeError('References require application records')
      const known = this.identities.get(v)
      if (known !== undefined) {
        this.packed(Tag.Reference)
        return this.packed(known)
      }
      this.packed(Tag.Identity)
      this.packed(this.identities.size + 1)
      this.identities.set(v, this.identities.size + 1)
    }
    checkIndex(v.typeId)
    checkIndex(v.version)
    this.count(v.fields.length)
    this.packed(v.typeId)
    this.packed(v.version)
    this.fields(v.fields, depth)
  }

  private fields (fields: [number, PofValue][], depth: number, size = 0x7fffffff, elementType?: UniformType): void {
    let last = -1
    for (const [index, field] of fields) {
      checkIndex(index, last)
      if (index >= size) throw new RangeError('Invalid sparse POF index')
      this.packed(index)
      this.value(field, depth + 1, elementType)
      last = index
    }
    this.packed(-1)
  }

  private declaration (type: UniformType): void {
    checkUniformType(type)
    this.packed(uniformTags[type])
  }

  private sequence (tag: Tag, values: PofValue[], depth: number, elementType?: UniformType): void {
    this.count(values.length)
    this.packed(tag)
    if (elementType !== undefined) this.declaration(elementType)
    this.packed(values.length)
    for (const item of values) this.value(item, depth + 1, elementType)
  }

  private uniformMap (map: UniformMapNode, depth: number): void {
    this.count(map.value.length * 2)
    this.packed(map.valueType === undefined ? Tag.UniformKeysMap : Tag.UniformMap)
    this.declaration(map.keyType)
    if (map.valueType !== undefined) this.declaration(map.valueType)
    this.packed(map.value.length)
    const seen = new Set()
    for (const [key, value] of map.value) {
      this.value(key, depth + 1, map.keyType)
      checkUniformKey(seen, key, map.keyType)
      this.value(value, depth + 1, map.valueType)
    }
  }

  private scalar (v: Scalar): void {
    switch (v.type) {
      case 'Boolean':
        if (typeof v.value !== 'boolean') throw new TypeError('Expected POF Boolean')
        return this.byte(v.value ? 1 : 0)
      case 'Octet':
        if (!Number.isInteger(v.value) || v.value < 0 || v.value > 255) throw new RangeError('Invalid POF octet')
        return this.byte(v.value)
      case 'Short': return this.integer(Tag.Short, v.value)
      case 'Integer': return this.integer(Tag.Integer, v.value)
      case 'Long': return this.integer(Tag.Long, v.value)
      case 'BigInteger':
        return this.packed(v.value, 128)
      case 'Float': return this.floatingPoint(Tag.Float, v.value)
      case 'Double': return this.floatingPoint(Tag.Double, v.value)
      case 'String': return this.string(v.value)
      case 'Char': return this.character(v.value)
      case 'Binary': return this.octets(v.type, v.value)
    }
  }

  private opaque (v: Extract<PofValue, { type: 'Opaque' }>, depth: number): void {
    if (this.identities) throw new TypeError('Opaque POF values are unsupported in graphs')
    // Never trust a caller-provided node or cached limits. Charge the entire
    // payload together with the known fields and surrounding containers.
    const reader = new Reader(v.payload, this.limits)
    reader.readOpaque(v.tag)
    this.count(reader.usedElements)
    this.checkDepth(depth + reader.usedDepth)
    this.packed(v.tag)
    const at = this.reserve(v.payload.length)
    this.buffer.set(v.payload, at)
  }

  private value (v: PofValue, depth: number, declared?: UniformType): void {
    this.checkDepth(depth)
    if (declared !== undefined && v.type !== declared) {
      throw new TypeError('Expected uniform POF element of type ' + declared)
    }
    switch (v.type) {
      case 'null': return this.packed(Tag.Null)
      case 'Compact': return this.packed(compactTag(v.value))
      case 'Boolean': case 'Octet': case 'Char': case 'String': case 'Binary':
      case 'Short': case 'Integer': case 'Long': case 'BigInteger': case 'Float': case 'Double':
        if (declared === undefined) this.packed(uniformTags[v.type])
        return this.scalar(v)
      case 'Decimal32': case 'Decimal64': case 'Decimal128':
        checkedDecimal(v)
        this.packed(decimalTags[v.type])
        this.packed(v.unscaled, 128)
        return this.packed(v.scale)
      case 'RawArray': return this.octets(v.type, v.value, v.width)
      case 'Opaque': return this.opaque(v, depth)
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
      case 'YearMonthInterval':
        this.packed(Tag.YearMonth)
        this.packed(v.years)
        return this.packed(v.months)
      case 'TimeInterval': case 'DayTimeInterval':
        this.packed(v.type === 'TimeInterval' ? Tag.TimeInterval : Tag.DayTime)
        if (v.type === 'DayTimeInterval') this.packed(v.days)
        this.packed(v.hours)
        this.packed(v.minutes)
        this.packed(v.seconds)
        return this.packed(v.nanos)
      case 'SparseArray':
        this.count(v.size)
        this.packed(v.elementType === undefined ? Tag.SparseArray : Tag.UniformSparseArray)
        if (v.elementType !== undefined) this.declaration(v.elementType)
        this.packed(v.size)
        return this.fields(v.fields, depth, v.size, v.elementType)
      case 'boolean[]':
        this.arrayHeader(Tag.Boolean, v.value.length)
        for (const b of v.value) this.byte(b ? 1 : 0)
        return
      case 'char[]': return this.chars(v.value)
      case 'short[]': case 'int[]': case 'long[]':
        return this.integers(v.type, v.value)
      case 'float[]': case 'double[]': return this.floats(v.value)
      case 'UniformCollection':
        return this.sequence(Tag.UniformCollection, v.value, depth, v.elementType)
      case 'Object[]':
        if (v.elementType !== undefined) checkArrayType(v.elementType)
        return this.sequence(v.elementType === undefined ? Tag.Array : Tag.UniformArray, v.value, depth, v.elementType)
      case 'List': return this.sequence(Tag.List, v.value, depth)
      case 'UniformMap': return this.uniformMap(v, depth)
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
  private identities?: WireRecord[]
  private opaqueNesting = 0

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

  readOpaque (tag: number): void {
    const value = this.value(tag, 0)
    if (value.type !== 'Opaque' || this.offset !== this.buffer.length) {
      throw new TypeError('Invalid opaque POF payload')
    }
  }

  private opaqueDeclaration (tag: number): boolean {
    return !this.identities && (tag >= 1000 || tag === Tag.Quad ||
      tag === Tag.Decimal32 || tag === Tag.Decimal64 || tag === Tag.Decimal128)
  }

  private opaque (tag: number, start: number, scan: () => unknown): PofValue {
    if (this.identities) throw new TypeError('Opaque POF values are unsupported in graphs')
    this.opaqueNesting++
    try { scan() } finally { this.opaqueNesting-- }
    const payload = this.buffer.subarray(start, this.offset)
    // Nested nodes are discarded by the outer scan. Own the returned bytes
    // once, without copying a large nested payload at every nesting level.
    return { type: 'Opaque', tag, payload: this.opaqueNesting ? payload : Buffer.from(payload) }
  }

  graph (): WireRecord {
    this.identities = []
    if (this.buffer[1] !== identityMarker) throw new TypeError('Expected a POF identity root')
    const root = this.read(true)
    if (root.type !== 'UserType') throw new TypeError('Expected a POF record')
    return root
  }

  private reference (tag: Tag.Identity | Tag.Reference, depth: number): WireRecord {
    const records = this.identities
    if (!records) throw new TypeError('Unsupported POF type ' + tag + ' outside a graph')
    const id = this.int()
    if (tag === Tag.Reference) {
      if (id < 1 || id > records.length) throw new Error('Unknown POF reference')
      return records[id - 1]
    }
    if (id !== records.length + 1) throw new Error('Out-of-order POF identity')
    const typeId = this.int()
    if (typeId < 1000) throw new TypeError('Identity requires a POF application record')
    // Reserve the node before visiting fields so a child can point back to it.
    const node: WireRecord = { type: 'UserType', typeId, version: 0, fields: [] }
    records.push(node)
    return Object.assign(node, this.userType(typeId, depth))
  }

  // Only called on an already validated PofFrame. Reuse the wire reader to
  // advance over siblings without consulting bindings or re-encoding them.
  locate (path: readonly number[]): PropertySpan {
    if (!path.length || path.length > this.limits.maxDepth) throw new RangeError('Invalid POF property path')
    if (this.byte() !== FMT_EXT) throw new Error('Invalid POF frame')
    for (const [depth, wanted] of path.entries()) {
      checkIndex(wanted, -1)
      const span = this.locateField(wanted, depth, depth + 1 === path.length)
      if (span) return span
    }
    throw new Error('Invalid POF property path')
  }

  // Leave the cursor on the child record when the path continues.
  private locateField (wanted: number, depth: number, leaf: boolean): PropertySpan | undefined {
    if (this.int() < 1000) throw new TypeError('Expected a POF application record')
    this.int() // version
    for (;;) {
      const start = this.offset
      const index = this.int()
      if (index < 0 || index > wanted) {
        if (!leaf) throw new Error('Missing POF parent property')
        return { start, value: start, end: start }
      }
      if (index === wanted && !leaf) return undefined
      const value = this.offset
      this.value(this.int(), depth + 1)
      if (index === wanted) return { start, value, end: this.offset }
    }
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

  private elements (tag: number, length: number, depth: number): PofValue[] {
    return Array.from({ length }, () => this.value(tag, depth + 1))
  }

  private uniformMap (tag: number, depth: number): PofValue {
    const start = this.offset
    const keyTag = this.int()
    const opaqueKey = this.opaqueDeclaration(keyTag)
    const keyType = opaqueKey ? undefined : uniformType(keyTag)
    const valueTag = tag === Tag.UniformMap ? this.int() : undefined
    const opaqueValue = valueTag !== undefined && this.opaqueDeclaration(valueTag)
    const valueType = valueTag === undefined || opaqueValue ? undefined : uniformType(valueTag)
    if (opaqueKey || opaqueValue) {
      return this.opaque(tag, start, () => {
        const length = this.length(2)
        const seen = new Set()
        for (let i = 0; i < length; i++) {
          const begin = this.offset
          const key = this.value(keyTag, depth + 1)
          if (keyType !== undefined) checkUniformKey(seen, key, keyType)
          else {
            const identity = this.buffer.subarray(begin, this.offset).toString('base64')
            if (seen.has(identity)) throw new TypeError('Duplicate uniform POF map key')
            seen.add(identity)
          }
          this.value(valueTag ?? this.int(), depth + 1)
        }
      })
    }
    const length = this.length(2)
    const seen = new Set()
    const value: [PofValue, PofValue][] = []
    for (let i = 0; i < length; i++) {
      const key = this.value(keyTag, depth + 1)
      checkUniformKey(seen, key, keyType!)
      value.push([key, this.value(valueTag ?? this.int(), depth + 1)])
    }
    return { type: 'UniformMap', keyType: keyType!, valueType, value }
  }

  private uniformArray (depth: number): PofValue {
    const start = this.offset
    const kind = this.int()
    if (this.opaqueDeclaration(kind)) {
      return this.opaque(Tag.UniformArray, start, () => this.elements(kind, this.length(), depth))
    }
    if (kind === Tag.Octet) return { type: 'byte[]', value: Buffer.from(this.bytes()) }
    const length = this.length()
    switch (kind) {
      case Tag.Boolean: return { type: 'boolean[]', value: Array.from({ length }, () => this.boolean()) }
      case Tag.Char: return { type: 'char[]', value: Array.from({ length }, () => this.charUnit()).join('') }
      case Tag.Short: return { type: 'short[]', value: Array.from({ length }, () => Number(this.packed(16))) }
      case Tag.Integer: return { type: 'int[]', value: Array.from({ length }, () => this.int()) }
      case Tag.Long: return { type: 'long[]', value: Array.from({ length }, () => this.packed(64)) }
      case Tag.Float: case Tag.Double: return this.floats(kind, length)
      default: {
        const elementType = uniformType(kind)
        checkArrayType(elementType)
        return { type: 'Object[]', elementType, value: this.elements(kind, length, depth) }
      }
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

  private sparse (depth: number, tag?: number): PofValue {
    const elementType = tag === undefined ? undefined : uniformType(tag)
    return { type: 'SparseArray', ...this.sparseFields(depth, tag), elementType }
  }

  private sparseFields (depth: number, tag?: number): { size: number, fields: [number, PofValue][] } {
    const size = this.int()
    this.count(size)
    const fields: [number, PofValue][] = []
    let last = -1
    for (let i = this.int(); i !== -1; i = this.int()) {
      if (i <= last || i >= size) throw new RangeError('Invalid sparse POF index')
      fields.push([i, this.value(tag ?? this.int(), depth + 1)])
      last = i
    }
    return { size, fields }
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
      case Tag.Identity: case Tag.Reference: return this.reference(tag, depth)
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
      case Tag.Quad: return this.opaque(tag, this.offset, () => this.take(16))
      case Tag.Date: return this.date()
      case Tag.Time: return this.time()
      case Tag.Timestamp: return new Timestamp(this.date(), this.time())
      case Tag.YearMonth: return new YearMonthInterval(this.int(), this.int())
      case Tag.TimeInterval: return new TimeInterval(this.int(), this.int(), this.int(), this.int())
      case Tag.DayTime: return new DayTimeInterval(this.int(), this.int(), this.int(), this.int(), this.int())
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
      case Tag.UniformArray: return this.uniformArray(depth)
      case Tag.UniformSparseArray: {
        const start = this.offset
        const kind = this.int()
        return this.opaqueDeclaration(kind)
          ? this.opaque(tag, start, () => this.sparseFields(depth, kind)) : this.sparse(depth, kind)
      }
      case Tag.UniformCollection: {
        const start = this.offset
        const kind = this.int()
        if (this.opaqueDeclaration(kind)) {
          return this.opaque(tag, start, () => this.elements(kind, this.length(), depth))
        }
        return { type: 'UniformCollection', elementType: uniformType(kind), value: this.elements(kind, this.length(), depth) }
      }
      case Tag.UniformKeysMap: case Tag.UniformMap: return this.uniformMap(tag, depth)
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
          const start = this.offset
          const key = this.value(this.int(), depth + 1)
          this.resultKeys?.set(key, this.buffer.subarray(start, this.offset))
          pairs.push([key, this.value(this.int(), depth + 1)])
        }
        return { type: 'Map', value: pairs }
      }
      default:
        if (tag >= 0 && this.identities) throw new TypeError('Missing POF record identity')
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

  serializeGraph (node: WireRecord): Buffer {
    return new Writer(this.limits).graph(node)
  }

  deserializeGraph (bytes: Uint8Array): WireRecord {
    return new Reader(bytes, this.limits).graph()
  }

  locate (frame: Uint8Array, path: readonly number[]): PropertySpan {
    return new Reader(frame, this.limits).locate(path)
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
