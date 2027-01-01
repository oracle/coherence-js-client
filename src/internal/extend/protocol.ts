/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { randomBytes } from 'node:crypto'
import { PofSerializer, PofValue } from '../../pof'
import { PofFrame } from '../../pof-frame'

// Protocol messages are sparse, unframed POF records. Their type IDs belong
// to a channel's message factory, never to the application's POF registry.
export const maxFrame = 16 * 1024 * 1024
const wire = new PofSerializer({ maxBytes: maxFrame, maxDepth: 8, maxElements: 128 })
const messaging = 3
const service = 1
const cache = 10
export const versions = Object.freeze({ messaging, cacheService: service, namedCache: cache })
type Fields = [number, PofValue][]
const int = (value: number): PofValue => ({ type: 'Integer', value })
const long = (value: bigint): PofValue => ({ type: 'Long', value })
const str = (value: string): PofValue => ({ type: 'String', value })
const binary = (value: Buffer): PofValue => ({ type: 'Binary', value })
const packed = (n: number) => wire.serializeRaw(int(n)).subarray(1)

function requireWire (valid: boolean): asserts valid {
  if (!valid) throw new Error('Invalid Extend response')
}

// Both the length and channel ID are nonnegative packed Int32s. A prefix
// may straddle TCP chunks. Reject a sign bit, overflow and nonminimal forms.
function prefix (bytes: Buffer): [number, number] | undefined {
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

/** Exactly one reply is outstanding. No unsolicited messages in this profile. */
export class FrameReader {
  private readonly header = Buffer.alloc(5)
  private used = 0
  private body?: Buffer
  private offset = 0

  push (bytes: Buffer): Buffer | undefined {
    let pos = 0
    while (!this.body && pos < bytes.length) {
      this.header[this.used++] = bytes[pos++]
      const size = prefix(this.header.subarray(0, this.used))
      if (size) {
        requireWire(size[0] > 0 && size[0] <= maxFrame)
        this.body = Buffer.alloc(size[0])
      }
    }
    if (!this.body) return
    requireWire(bytes.length - pos <= this.body.length - this.offset)
    this.offset += bytes.copy(this.body, this.offset, pos)
    return this.offset === this.body.length ? this.body : undefined
  }
}

function frame (channel: number, typeId: number, version: number, fields: Fields): Buffer {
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

function request<T> (channel: number, version: number, type: number, id: bigint, fields: Fields,
                     result: (value: PofValue) => T, responseType = 0): Request<T> {
  return {
    bytes: frame(channel, type, version, [[0, long(id)], ...fields]),
    read (body) {
      const ch = prefix(body)
      requireWire(ch?.[0] === channel)
      const record = wire.deserializeRaw(body.subarray(ch[1]))
      // Channel zero's factory can predate negotiation and reply with v4.
      requireWire(record.type === 'UserType' && record.typeId === responseType &&
        (record.version === version || (channel === 0 && record.version === 4)))
      const [correlation, failure] = record.fields
      requireWire(correlation?.[0] === 0 && correlation[1].type === 'Long' && correlation[1].value === id)
      if (failure?.[0] === 1 && failure[1].type === 'Compact' && failure[1].value === true) {
        throw new Error('Extend peer rejected the request')
      }
      requireWire(record.fields.length === 2 && record.fields[1][0] === 3)
      return result(record.fields[1][1])
    }
  }
}

function uuid (): PofValue {
  const fields: Fields = [[0, long(BigInt(Date.now()))]]
  const words = randomBytes(24)
  for (let i = 0; i < 6; ++i) fields.push([i + 1, int(words.readInt32BE(i * 4))])
  return { type: 'UserType', typeId: 14, version: 0, fields }
}

function checkUUID (v: PofValue) {
  requireWire(v.type === 'UserType' && v.typeId === 14 && v.version === 0)
  // Zero-valued words can be omitted by the Java writer.
  requireWire(v.fields[0]?.[0] === 0 && v.fields[0][1].type === 'Long')
  for (const [index, word] of v.fields.slice(1)) requireWire(index <= 6 && word.type === 'Integer')
}

export function openConnection (id: bigint): Request<void> {
  const range = (name: string, v: number): [PofValue, PofValue] =>
    [str(name + 'Protocol'), { type: 'int[]', value: [v, v] }]
  const protocols: PofValue = { type: 'Map', value: [
    range('Messaging', messaging), range('CacheService', service), range('NamedCache', cache)
  ] }
  return request(0, messaging, 1, id, [[1, uuid()], [2, int(5)], [3, protocols]], value => {
    requireWire(value.type === 'Object[]' && value.value.length === 2)
    value.value.forEach(checkUUID)
  })
}

function channelId (value: PofValue): number {
  requireWire(value.type === 'Integer' && value.value > 0)
  return value.value
}

export const openService = (id: bigint) => request(0, messaging, 11, id,
  [[1, str('CacheServiceProtocol')], [2, str('CacheServiceProxy')]], channelId, 12)

export const ensureCache = (channel: number, id: bigint, name: string) =>
  request(channel, service, 1, id, [[1, str(name)]], value => {
    requireWire(value.type === 'String')
    const match = /^channel:([1-9]\d{0,9})#NamedCacheProtocol$/.exec(value.value)
    requireWire(match !== null && Number(match[1]) <= 0x7fffffff)
    return Number(match[1])
  })

export const acceptChannel = (id: bigint, channel: number) =>
  request(0, messaging, 13, id, [[1, int(channel)]], value => {
    requireWire(channelId(value) === channel)
  }, 14)

// NotifyChannelClosed is one-way. It has no Request ID or response.
export const closeChannel = (channel: number) => frame(0, 20, messaging, [[0, int(channel)]])

// A singleton GetAll preserves membership in the same operation as the read.
// Only Binary properties carry external application frames (including null).
export const lookup = (channel: number, id: bigint, key: Buffer) =>
  request(channel, cache, 21, id, [[1, { type: 'Object[]', value: [binary(key)] }]], value => {
    requireWire(value.type === 'Map' && value.value.length <= 1)
    if (!value.value.length) return undefined
    const [k, v] = value.value[0]
    requireWire(k.type === 'Binary' && key.equals(k.value) && v.type === 'Binary')
    return new PofFrame(v.value)
  })

// Ask the mutation itself for the previous value. A missing Binary is
// different from a Binary containing a complete POF null.
function previous (value: PofValue): PofFrame | null {
  if (value.type === 'null') return null
  requireWire(value.type === 'Binary')
  return new PofFrame(value.value)
}

const returnRequired: PofValue = { type: 'Compact', value: true }
export const put = (channel: number, id: bigint, key: Buffer, value: Buffer) =>
  request(channel, cache, 5, id, [[1, binary(key)], [2, binary(value)], [4, returnRequired]], previous)
export const remove = (channel: number, id: bigint, key: Buffer) =>
  request(channel, cache, 6, id, [[1, binary(key)], [2, returnRequired]], previous)
