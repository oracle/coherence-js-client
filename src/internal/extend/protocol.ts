/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { canonical } from './keys'
import type { EntryChange } from '../../events'
import { randomBytes } from 'node:crypto'
import { PofSerializer, PofValue } from '../../pof'
import type { Endpoint, Route } from './route'
import { ExtendProxyNotFoundError } from '../../transport'
import { PofFrame } from '../../pof-frame'

// Protocol messages are sparse, unframed POF records. Their type IDs belong
// to a channel's message factory, never to the application's POF registry.
export const maxFrame = 16 * 1024 * 1024
const wire = new PofSerializer({ maxBytes: maxFrame, maxDepth: 68, maxElements: 1 << 20 })
// Redirects can include a bounded stack of portable exception strings.
const handshake = new PofSerializer({ maxBytes: maxFrame, maxDepth: 8, maxElements: 2048 })
const messaging = 3
const service = 1
const cache = 10
const currentCache = 11
// Minimum codec defaults for isolated wire vectors. Live peers always pass
// their selected factory explicitly, including after redirects and recovery.
export const versions = Object.freeze({ messaging, cacheService: service, namedCache: cache })
export type Fields = [number, PofValue][]
const int = (value: number): PofValue => ({ type: 'Integer', value })
const long = (value: bigint): PofValue => ({ type: 'Long', value })
const str = (value: string): PofValue => ({ type: 'String', value })
export const binary = (value: Buffer): PofValue => ({ type: 'Binary', value })
const packed = (n: number) => wire.serializeRaw(int(n)).subarray(1)

export function requireWire (valid: boolean): asserts valid {
  if (!valid) throw new Error('Invalid Extend response')
}

// Both the length and channel ID are nonnegative packed Int32s. A prefix
// may straddle TCP chunks. Reject a sign bit, overflow and nonminimal forms.
export function prefix (bytes: Buffer): [number, number] | undefined {
  let n = 0
  for (let i = 0; i < bytes.length; ++i) {
    const b = bytes[i]
    requireWire(i !== 0 || !(b & 0x40))
    requireWire(i !== 4 || b <= 15)
    n += i === 0 ? b & 63 : (b & 127) * 2 ** (7 * i - 1)
    if (b < 128) {
      requireWire(i === 0 || b !== 0)
      return [n, i + 1]
    }
  }
  return undefined
}

/** A socket may split or coalesce lifecycle notifications and replies. */
export class FrameReader {
  private readonly header = Buffer.alloc(5)
  private used = 0
  private body?: Buffer
  private offset = 0

  push (bytes: Buffer): Buffer | undefined {
    const result = this.read(bytes)
    requireWire(result.used === bytes.length)
    return result.body
  }

  read (bytes: Buffer): { used: number, body?: Buffer } {
    let pos = 0
    while (!this.body && pos < bytes.length) {
      this.header[this.used++] = bytes[pos++]
      const size = prefix(this.header.subarray(0, this.used))
      if (size) {
        requireWire(size[0] > 0 && size[0] <= maxFrame)
        this.body = Buffer.alloc(size[0])
      }
    }
    if (!this.body) return { used: pos }
    const copied = bytes.copy(this.body, this.offset, pos)
    this.offset += copied
    const used = pos + copied
    if (this.offset < this.body.length) return { used }
    const body = this.body
    this.used = this.offset = 0
    this.body = undefined
    return { body, used }
  }
}

export function frame (channel: number, typeId: number, version: number, fields: Fields): Buffer {
  const ch = packed(channel)
  const message = wire.serializeRaw({ type: 'UserType', typeId, version, fields })
  const size = ch.length + message.length
  if (size > maxFrame) throw new RangeError('Extend frame too large')
  return Buffer.concat([packed(size), ch, message])
}

export interface Request<T> {
  bytes: Buffer
  read: (body: Buffer) => T
}

export function reply (body: Buffer, channel: number, version: number, id: bigint, responseType: number): Fields {
  const ch = prefix(body)
  requireWire(ch?.[0] === channel)
  const serializer = channel === 0 ? handshake : wire
  const record = serializer.deserializeRaw(body.subarray(ch[1]))
  // Channel zero's factory can predate negotiation and reply with v4.
  requireWire(record.type === 'UserType' && record.typeId === responseType &&
    (record.version === version || (channel === 0 && record.version === 4)))
  const [correlation] = record.fields
  requireWire(correlation?.[0] === 0 && correlation[1].type === 'Long' && correlation[1].value === id)
  return record.fields.slice(1)
}

export function flag (field: Fields[number] | undefined, index: number) {
  return field?.[0] === index && field[1].type === 'Compact' && field[1].value === true
}

export class Rejected extends Error {}

export function rejection (): never {
  // Never surface the remote exception message, stack or identity.
  throw new Rejected('Extend peer rejected the request')
}

export function request<T> (channel: number, version: number, type: number, id: bigint, fields: Fields,
                     result: (value: PofValue) => T, responseType = 0): Request<T> {
  return {
    bytes: frame(channel, type, version, [[0, long(id)], ...fields]),
    read (body) {
      const entries = reply(body, channel, version, id, responseType)
      if (flag(entries[0], 1)) rejection()
      requireWire(entries.length === 1 && entries[0][0] === 3)
      return result(entries[0][1])
    }
  }
}

function uuid (): PofValue {
  const fields: Fields = [[0, long(BigInt(Date.now()))]]
  const words = randomBytes(24)
  for (let i = 0; i < 6; ++i) fields.push([i + 1, int(words.readInt32BE(i * 4))])
  return { type: 'UserType', typeId: 14, version: 0, fields }
}

export function checkUUID (v: PofValue) {
  requireWire(v.type === 'UserType' && v.typeId === 14 && v.version === 0)
  // Zero-valued words can be omitted by the Java writer.
  requireWire(v.fields[0]?.[0] === 0 && v.fields[0][1].type === 'Long')
  for (const [index, word] of v.fields.slice(1)) requireWire(index <= 6 && word.type === 'Integer')
}

export const yes: PofValue = { type: 'Compact', value: true }
const identity = (index: number, bytes?: Buffer): Fields =>
  bytes ? [[index, { type: 'byte[]', value: bytes }]] : []

function endpoint (v: PofValue): Endpoint {
  requireWire(v.type === 'Object[]' && !v.elementType && v.value.length === 2)
  const [host, number] = v.value
  requireWire(host.type === 'String' && number.type === 'Integer')
  const port = number.value
  if (port >= 0 && port <= 0xffff) return { host: host.value, port }
  // Java MultiplexedSocketProvider checks the high word, not the sign.
  // A multiplexed port is the ones' complement of (base << 16 | subport).
  return { host: host.value, port: ~port >>> 16, subport: ~port & 0xffff }
}

function redirect (fields: Fields): Endpoint[] {
  if (fields.length !== 4 || fields[1][0] !== 3 || !flag(fields[2], 10) || fields[3][0] !== 11) rejection()
  const ex = fields[1][1]
  requireWire(ex.type === 'UserType' && ex.typeId === 3 && ex.version === 0 && ex.fields.length === 4)
  const [name, message, stack, cause] = ex.fields
  requireWire(name[0] === 0 && name[1].type === 'String' &&
    name[1].value === 'com.tangosol.net.messaging.ConnectionException')
  requireWire(message[0] === 1 && message[1].type === 'String' && cause[0] === 3 && cause[1].type === 'null')
  requireWire(stack[0] === 2 && stack[1].type === 'UniformCollection' &&
    stack[1].elementType === 'String' && stack[1].value.length <= 1024)
  const list = fields[3][1]
  requireWire(list.type === 'List' && list.value.length > 0 && list.value.length <= 32)
  return list.value.map(endpoint)
}

export type Profile = 'cache' | 'topic'
export type Selection = Readonly<Record<string, number>>
export function openConnection (id: bigint, route?: Route, discovery = false, redirected = false, profile: Profile = 'cache'):
Request<Endpoint[] | Selection> {
  const offered = new Map<string, [number, number]>()
  const range = (name: string, current: number, minimum = current): [PofValue, PofValue] => {
    const protocol = name + 'Protocol'
    offered.set(protocol, [current, minimum])
    return [str(protocol), { type: 'int[]', value: [current, minimum] }]
  }
  const protocols: PofValue = { type: 'Map', value: [range('Messaging', messaging)] }
  if (discovery) protocols.value.push(range('NameService', 1))
  else if (profile === 'topic') protocols.value.push(range('TopicService', 1), range('NamedTopic', 1))
  else protocols.value.push(range('CacheService', service), range('NamedCache', currentCache, cache))
  const fields: Fields = [[0, long(id)], [1, uuid()], [2, int(5)], [3, protocols]]
  if (!discovery) fields.push(...identity(4, route?.identity))
  if (route?.cluster) fields.push([6, str(route.cluster)])
  const receiver = discovery ? 'NameService' : route?.service
  if (receiver) fields.push([7, str(receiver)])
  if (!discovery) fields.push([10, yes])
  if (redirected) fields.push([11, yes])
  return {
    bytes: frame(0, 1, messaging, fields),
    read (body) {
      const entries = reply(body, 0, messaging, id, 0)
      if (flag(entries[0], 1)) {
        if (discovery || redirected) rejection()
        return redirect(entries)
      }
      const result = entries.shift()
      requireWire(result?.[0] === 3)
      const value = result[1]
      requireWire(value.type === 'Object[]' && value.value.length === 2)
      value.value.forEach(checkUUID)
      const selection = Object.fromEntries(Array.from(offered, ([name, [current]]) => [name, current]))
      if (entries[0]?.[0] === 6) {
        const map = entries.shift()![1]
        requireWire(map.type === 'Map')
        const seen = new Set<string>()
        for (const [name, version] of map.value) {
          requireWire(name.type === 'String' && version.type === 'Integer')
          const range = offered.get(name.value)
          requireWire(!!range && !seen.has(name.value) && version.value >= range[1] && version.value <= range[0])
          seen.add(name.value)
          selection[name.value] = version.value
        }
      }
      requireWire(entries.length === (redirected ? 1 : 0))
      if (redirected) requireWire(flag(entries[0], 10))
      return Object.freeze(selection)
    }
  }
}

function channelId (value: PofValue): number {
  requireWire(value.type === 'Integer' && value.value > 0)
  return value.value
}

export function openService (id: bigint, token?: Buffer, profile: Profile = 'cache') {
  const service = profile === 'topic' ? 'TopicService' : 'CacheService'
  return request(0, messaging, 11, id,
    [[1, str(service + 'Protocol')], [2, str(service + 'Proxy')], ...identity(3, token)], channelId, 12)
}

export const openDirectory = (id: bigint) => request(0, messaging, 11, id,
  [[1, str('NameServiceProtocol')], [2, str('NameService')]], channelId, 12)

export const locate = (channel: number, id: bigint, proxy: string) =>
  request(channel, 1, 1, id, [[1, str(proxy)]], value => {
    if (value.type === 'null') throw new ExtendProxyNotFoundError()
    return endpoint(value)
  })

export const ensureCache = (channel: number, id: bigint, name: string) =>
  request(channel, service, 1, id, [[1, str(name)]], value => {
    requireWire(value.type === 'String')
    const match = /^channel:([1-9]\d{0,9})#NamedCacheProtocol$/.exec(value.value)
    requireWire(match !== null && Number(match[1]) <= 0x7fffffff)
    return Number(match[1])
  })

export const acceptChannel = (id: bigint, channel: number, token?: Buffer) =>
  request(0, messaging, 13, id, [[1, int(channel)], ...identity(2, token)], value => {
    requireWire(channelId(value) === channel)
  }, 14)

// NotifyChannelClosed is one-way. It has no Request ID or response.
export const closeChannel = (channel: number) => frame(0, 20, messaging, [[0, int(channel)]])

// A singleton GetAll preserves membership in the same operation as the read.
// Only Binary properties carry external application frames (including null).
export const lookup = (channel: number, id: bigint, key: Buffer, version = cache) =>
  request(channel, version, 21, id, [[1, { type: 'Object[]', value: [binary(key)] }]], value => {
    requireWire(value.type === 'Map' && value.value.length <= 1)
    if (!value.value.length) return undefined
    const [k, v] = value.value[0]
    requireWire(k.type === 'Binary' && canonical(key).equals(canonical(k.value)) && v.type === 'Binary')
    return new PofFrame(v.value)
  })

// Ask the mutation itself for the previous value. A missing Binary is
// different from a Binary containing a complete POF null.
function previous (value: PofValue): PofFrame | null {
  if (value.type === 'null') return null
  requireWire(value.type === 'Binary')
  return new PofFrame(value.value)
}

export const put = (channel: number, id: bigint, key: Buffer, value: Buffer, ttl = 0, version = cache) => {
  const fields: Fields = [[1, binary(key)], [2, binary(value)]]
  if (ttl) fields.push([3, long(BigInt(ttl))])
  fields.push([4, yes])
  return request(channel, version, 5, id, fields, previous)
}
export const remove = (channel: number, id: bigint, key: Buffer, version = cache) =>
  request(channel, version, 6, id, [[1, binary(key)], [2, yes]], previous)

export function destroy (channel: number, id: bigint, name: string) {
  return request(channel, service, 2, id, [[1, str(name)]], value => requireWire(value.type === 'Boolean' && value.value))
}

export interface Change extends EntryChange {
  filters: bigint[]
}

export type Notification = { id: number } & (
  { kind: 'entry', change: Change } | { kind: 'closed' | 'truncate' | 'no-storage' }
)

function numberField (v: PofValue | undefined): number {
  if (!v) return 0
  requireWire(v.type === 'Integer' || v.type === 'Compact')
  requireWire(typeof v.value === 'number')
  return v.value
}

function eventBytes (v?: PofValue): Buffer | undefined {
  if (!v || v.type === 'null') return undefined
  requireWire(v.type === 'Binary')
  return Buffer.from(v.value)
}

// NamedCache 10–11. Truncate is a lifecycle marker, never a keyless update.
// Request priming requires v6. Event priming and expiry require v7 and v9.
function mapEvent (channel: number, entries: Fields): Notification {
  const fields = new Map(entries)
  const bit = (i: number) => {
    const field = fields.get(i)
    if (!field) return false
    requireWire(field.type === 'Compact' && field.value === true)
    return true
  }
  requireWire(entries.every(([index]) => index <= 9))
  const ids = fields.get(1)
  requireWire(!ids || ids.type === 'null' || ids.type === 'long[]')
  // Java reserves a slot for each matched filter, even on another proxy.
  const filters = ids?.type === 'long[]' ? ids.value.filter(n => n !== BigInt(0)) : []
  requireWire(filters.every(n => n > BigInt(0)))
  let id = numberField(fields.get(0))
  const state = numberField(fields.get(6))
  requireWire(state === 0 || state === 1 || state === 2)
  const key = eventBytes(fields.get(2))
  const next = eventBytes(fields.get(3))
  const old = eventBytes(fields.get(4))
  const synthetic = bit(5)
  const priming = bit(8)
  const expired = bit(9)
  if (bit(7)) {
    requireWire(id === 0 && !key && !next && !old && !filters.length && !priming && !expired && state !== 2)
    return { id: channel, kind: 'truncate' }
  }
  if (id === (2 | 8 | 64) && priming && synthetic) id = 2
  requireWire(!!key && (id === 1 || id === 2 || id === 3))
  const checked = (bytes?: Buffer) => bytes && new PofFrame(bytes).toBuffer()
  return { id: channel, kind: 'entry', change: {
    id, key: new PofFrame(canonical(key)).toBuffer(), filters, synthetic, priming, expired,
    transformed: state === 2, newValue: checked(next), oldValue: checked(old)
  } }
}

export function lifecycle (body: Buffer, version = cache): Notification | undefined {
  const ch = prefix(body)
  requireWire(!!ch)
  const type = body[ch[1]]
  if (ch[0] && (type === 13 || type === 56)) {
    const message = wire.deserializeRaw(body.subarray(ch[1]))
    requireWire(message.type === 'UserType' && message.version === version)
    if (type === 13) return mapEvent(ch[0], message.fields)
    requireWire(message.fields.length === 0)
    return { id: ch[0], kind: 'no-storage' }
  }
  if (!ch[0] && type === 20) {
    const message = handshake.deserializeRaw(body.subarray(ch[1]))
    requireWire(message.type === 'UserType' && (message.version === messaging || message.version === 4))
    const [target, reason] = message.fields
    requireWire(target?.[0] === 0 && (!reason || (message.fields.length === 2 && reason[0] === 1 && reason[1].type === 'null')))
    return { id: channelId(target[1]), kind: 'closed' as const }
  }
  return undefined
}
