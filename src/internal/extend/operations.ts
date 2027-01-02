/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { Command, Send } from './connection'
import { canonical } from './keys'
import { binary, flag, frame, maxFrame, rejection, reply, request, requireWire, versions, yes, type Fields } from './protocol'
import { UncertainMutationError } from './peer'
import { PofFrame } from '../../pof-frame'
import { PofSerializer, type PofValue } from '../../pof'
import type { KeyIdentity, KeySpace } from '../../key-identity'
import { UnsupportedOperationError } from '../../transport'

const cache = versions.namedCache
const codec = new PofSerializer()
const maxPages = 4096
const maxCookie = 64 * 1024
const maxResponse = 128 * 1024 * 1024
export const maxRows = 1 << 20

export function expiry (ttl = 0) {
  if (!Number.isInteger(ttl) || ttl < -1 || ttl > 0x7fffffff) throw new RangeError('Invalid Extend expiry in milliseconds')
  return ttl
}

function simple<T> (code: number, fields: Fields, result: (v: PofValue) => T): Command<T> {
  return (channel, id, version = cache) => request(channel, version, code, id, fields, result)
}

export const ready: Command<boolean> = (channel, id, version = cache) => {
  if (version < 11) throw new UnsupportedOperationError('ready on NamedCache ' + version)
  return request(channel, version, 61, id, [], value => {
    requireWire(value.type === 'Boolean')
    return value.value
  })
}

function ack (v: PofValue) {
  requireWire(v.type === 'null')
}

function value (v: PofValue) {
  requireWire(v.type === 'Binary')
  return new PofFrame(v.value)
}

export const size = simple(1, [], v => {
  requireWire(v.type === 'Integer' && v.value >= 0)
  return v.value
})
export const contains = (bytes: Buffer) => simple(3, [[1, binary(bytes)]], v => {
  requireWire(v.type === 'Boolean')
  return v.value
})
export const clear = (truncate: boolean) => simple(8, truncate ? [[1, yes]] : [], ack)
export const putAll = (entries: [PofValue, PofValue][]) => simple(7, [[1, { type: 'Map', value: entries }]], ack)

export function index (add: boolean, extractor: PofValue, ordered: boolean, comparator?: PofValue) {
  const fields: Fields = add ? [[1, yes]] : []
  fields.push([2, extractor])
  if (ordered) fields.push([3, yes])
  if (comparator) fields.push([4, comparator])
  return simple(42, fields, ack)
}

export function invoke<T> (key: Buffer, processor: PofValue, result: (bytes: Buffer) => T): Command<T> {
  return simple(53, [[1, binary(key)], [2, processor]], v => result(value(v).toBuffer()))
}

export const aggregate = (keys: boolean, selector: PofValue, agent: PofValue) =>
  simple(keys ? 51 : 52, [[1, selector], [2, agent]], value)

// Stock CacheProcessors take inline objects. They do not receive ExternalizableHelper
// markers or partition-decorated keys, even though the outer request does.
export function inline (bytes: Buffer) {
  const node = codec.deserialize(bytes)
  if (!codec.serialize(node).equals(bytes)) throw new TypeError('Lossy inline POF operand')
  return node
}

export function record (typeId: number, ...items: PofValue[]): PofValue {
  return { type: 'UserType', typeId, version: 0, fields: items.map((item, index) => [index, item]) }
}

export const millis = (n: number): PofValue => ({ type: 'Long', value: BigInt(expiry(n)) })

export function putIfAbsent (item: PofValue, ttl: number) {
  if (!ttl) return record(475, item)
  // Read and conditionally put in one entry invocation. Java Map.putIfAbsent
  // permits a mapped null to be replaced.
  const identity = record(52)
  const read = record(95, identity)
  const write = record(91, record(74, identity), record(473, item, millis(ttl)))
  return record(90, { type: 'Object[]', value: [read, write] })
}

export function previousExpiring (bytes: Buffer) {
  const v = codec.deserialize(bytes)
  requireWire(v.type === 'Object[]' && !v.elementType && v.value.length === 2 && v.value[1].type === 'null')
  return codec.serialize(v.value[0])
}

export function conditional (bytes: Buffer, absent = false) {
  const v = codec.deserialize(bytes)
  if (absent && v.type === 'null') return false
  requireWire(v.type === 'Boolean' || (v.type === 'Compact' && typeof v.value === 'boolean'))
  return v.value as boolean
}

export interface KeyRow { key: Buffer }
export interface Row extends KeyRow { value: PofFrame }
type TransferRow<K extends boolean> = K extends true ? KeyRow : Row

export interface Selection {
  selector: PofValue
  keys: boolean
  expected?: ReadonlySet<KeyIdentity>
}

export function checkBudget (count: number, bytes: number) {
  if (count > maxRows || bytes > maxFrame) throw new RangeError('Extend request too large')
}

/** One selection, seen-key set and cookie history for the entire transfer.
 * Stage all rows before any projection or application reader is called. */
export class Transfer<K extends boolean = false> {
  readonly rows: TransferRow<K>[] = []
  private readonly seen = new Set<KeyIdentity>()
  private readonly cookies = new Set<string>()
  private bytes = 0
  private readonly keyResponse: boolean

  constructor (private readonly space: KeySpace, private readonly target: Selection,
               private readonly processor?: PofValue, private readonly noRows = false,
               private readonly keysOnly: K = false as K) {
    if (keysOnly && (processor || target.keys || noRows)) throw new TypeError('Key-only transfer requires a query')
    // InKeySetFilter can return requested-but-absent candidate keys on stock
    // storage. Keep its bounded entry transfer for explicit restrictions, then
    // discard validated values without invoking application readers.
    this.keyResponse = keysOnly && target.expected === undefined
  }

  private key (key: PofValue) {
    requireWire(key.type === 'Binary')
    const bytes = canonical(key.value)
    const id = this.space.wireIdentity(bytes)
    if (this.target.expected && !this.target.expected.has(id)) throw new Error('Unexpected Extend result key')
    if (this.seen.has(id)) throw new Error('Duplicate Extend result key')
    this.seen.add(id)
    if (this.seen.size > maxRows) throw new RangeError('Extend row limit exceeded')
    return bytes
  }

  private accept (entries: PofValue) {
    if (this.keyResponse) {
      requireWire(entries.type === 'List')
      for (const key of entries.value) this.rows.push({ key: this.key(key) } as TransferRow<K>)
    } else {
      requireWire(entries.type === 'Map' && (!this.noRows || !entries.value.length))
      for (const [key, data] of entries.value) {
        const bytes = this.key(key)
        const frame = value(data)
        this.rows.push((this.keysOnly ? { key: bytes } : { key: bytes, value: frame }) as TransferRow<K>)
      }
    }
  }

  private next (fields: Fields): Buffer | undefined {
    // Key Query returns collection 4 (format 1); entries use map 5
    // (format 2). InvokeFilter retains map 3. No LimitFilter state.
    if (!this.processor) {
      const format = fields.shift()
      requireWire(format?.[0] === 2 && format[1].type === 'Compact' && format[1].value === (this.keyResponse ? 1 : 2))
    }
    const entries = fields.shift()
    requireWire(entries?.[0] === (this.processor ? 3 : this.keyResponse ? 4 : 5))
    this.accept(entries[1])
    const cookie = fields[0]?.[0] === 6 ? fields.shift()![1] : undefined
    requireWire(fields.length === 2 && fields.every(([i, v], offset) => i === offset + 7 && v.type === 'null'))
    if (!cookie) return
    requireWire(cookie.type === 'Binary' && cookie.value.length > 0 && cookie.value.length <= maxCookie)
    const token = Buffer.from(cookie.value)
    const identity = token.toString('base64')
    if (this.cookies.has(identity) || this.cookies.size >= maxPages - 1) throw new Error('Invalid Extend continuation')
    this.cookies.add(identity)
    return token
  }

  private page (cookie?: Buffer): Command<Buffer | undefined> {
    const fields: Fields = [[1, this.target.selector]]
    if (this.processor) fields.push([2, this.processor])
    else if (this.keyResponse) fields.push([2, yes])
    if (cookie) fields.push([3, binary(cookie)])
    if (this.target.keys) {
      return simple(this.processor ? 54 : 21, fields, v => {
        this.accept(v)
        return undefined
      })
    }
    return (channel, id, version = cache) => ({
      bytes: frame(channel, this.processor ? 55 : 41, version, [[0, { type: 'Long', value: id }], ...fields]),
      read: body => {
        this.bytes += body.length
        if (this.bytes > maxResponse) throw new RangeError('Extend response byte limit exceeded')
        const result = reply(body, channel, version, id, 1000)
        if (flag(result[0], 1)) rejection()
        return this.next(result)
      }
    })
  }

  async run (send: Send, signal: AbortSignal) {
    let cookie: Buffer | undefined
    try {
      do {
        signal.throwIfAborted()
        cookie = await send(this.page(cookie), !!this.processor)
      } while (cookie)
      return this.rows
    } catch (err) {
      // Completed fragments may already have mutated storage.
      if (this.processor && this.cookies.size && !(err instanceof UncertainMutationError)) throw new UncertainMutationError(err)
      throw err
    }
  }
}
