/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { PofValue } from '../../pof'
import { PofFrame } from '../../pof-frame'
import type { PublishResult, PublishStatus, TopicPosition } from '../../named-topic'
import type { CommitResult } from '../../topic-subscriber'
import { checkUUID, type Fields, requireWire } from './protocol'

export const maxBatch = 65536
export type Kind = 'topic' | 'publisher' | 'subscriber'
export const ensure = { topic: 5, publisher: 8, subscriber: 12 } as const
export const int = (value: number): PofValue => ({ type: 'Integer', value })
export const str = (value: string): PofValue => ({ type: 'String', value })

type Field = PofValue | undefined

export function empty (value: PofValue) {
  requireWire(value.type === 'null')
}

export function integer (v: Field): number {
  requireWire(v?.type === 'Integer' || (v?.type === 'Compact' && typeof v.value === 'number' && Number.isInteger(v.value)))
  return v.value as number
}

function long (v: Field): bigint {
  requireWire(v?.type === 'Long')
  return v.value
}

function text (v: Field): string {
  requireWire(v?.type === 'String')
  return v.value
}

// Decode only system records with the specified version and fields. Never
// invoke an application's POF bindings on a protocol status or exception.
function record (value: Field, type: number, allowed: number[], version = 0) {
  requireWire(value?.type === 'UserType' && value.typeId === type && value.version === version &&
    value.fields.every(([i]) => allowed.includes(i)))
  return new Map(value.fields)
}

export function enumName (v: Field, type: number) {
  return text(record(v, type, [0]).get(0))
}

function array (value: PofValue, size: number) {
  requireWire(value.type === 'Object[]' && !value.elementType && value.value.length === size)
  return value.value
}

function groupName (value: PofValue) {
  const group = record(value, 560, [0, 1])
  const name = text(group.get(0))
  if (group.has(1)) {
    requireWire(long(group.get(1)) > BigInt(0))
    return undefined
  }
  requireWire(!!name.trim())
  return name
}

export function groups (value: PofValue) {
  requireWire(value.type === 'List' && value.value.length <= maxBatch)
  const names = new Set<string>()
  for (const entry of value.value) {
    const name = groupName(entry)
    requireWire(name !== undefined && !names.has(name))
    names.add(name)
  }
  return names
}

export function channels (numbers: readonly number[]) {
  requireWire(numbers.length <= maxBatch &&
    numbers.every((n, i) => n >= 0 && (i === 0 || numbers[i - 1] < n)))
  return new Set(numbers)
}

export function owned (value: PofValue) {
  requireWire(value.type === 'List')
  return channels(value.value.map(integer))
}

function channelId (value: PofValue) {
  const match = /^channel:([1-9]\d{0,9})#NamedTopicProtocol$/.exec(text(value))
  requireWire(!!match && Number(match[1]) <= 0x7fffffff)
  return Number(match[1])
}

export interface Opened {
  id: number
  publisher?: { publisherId: bigint, maxBatchSize: bigint, channelCount: number }
}

export function opened (value: PofValue, kind: Kind, group?: string): Opened {
  if (kind === 'topic') return { id: channelId(value) }
  if (kind === 'publisher') {
    const [uri, owner, bytes, count] = array(value, 4)
    const maxBatchSize = long(bytes)
    const channelCount = integer(count)
    requireWire(channelCount > 0 && maxBatchSize > BigInt(0))
    return { id: channelId(uri), publisher: { channelCount, maxBatchSize, publisherId: long(owner) } }
  }
  const [uri, subscriber, assigned] = array(value, 3)
  const data = record(subscriber, 599, [0, 1, 2, 3])
  const notification = integer(data.get(0))
  const member = integer(data.get(1))
  const id = data.get(2)
  requireWire(!!id)
  checkUUID(id)
  requireWire(member > 0 && long(data.get(3)) === ((BigInt(member) << BigInt(32)) | BigInt(notification >>> 0)))
  requireWire(groupName(assigned) === group)
  return { id: channelId(uri) }
}

export function commitFields (channel: number, at: TopicPosition): Fields {
  return [[10, int(channel)], [11, { type: 'UserType', typeId: 580, version: 0,
    fields: [[0, { type: 'Long', value: at.page }], [1, int(at.offset)]] }]]
}

function position (value: Field): TopicPosition {
  const fields = record(value, 580, [0, 1])
  return Object.freeze({ page: fields.has(0) ? long(fields.get(0)) : BigInt(0),
    offset: fields.has(1) ? integer(fields.get(1)) : 0 })
}

function ordered (at: TopicPosition, previous?: TopicPosition) {
  requireWire(at.page >= BigInt(0) && at.offset >= 0 && (!previous ||
    previous.page < at.page || (previous.page === at.page && previous.offset < at.offset)))
}

function positions (raw: Field, channel: number, count: number): PublishStatus[] {
  if (!raw && count === 0) return []
  requireWire(raw?.type === 'SparseArray' && !raw.elementType && raw.size === count && raw.fields.length === count)
  let previous: TopicPosition | undefined
  return raw.fields.map(([index, item], i) => {
    const status = record(item, 540, [0, 1])
    requireWire(index === i && integer(status.get(0)) === channel)
    const at = position(status.get(1))
    ordered(at, previous)
    previous = at
    return { status: 'accepted', position: at }
  })
}

export function published (value: PofValue, channel: number, submittedCount: number): PublishResult {
  const result = record(value, 542, [0, 1, 2, 4, 5, 6])
  requireWire(integer(result.get(0)) === channel)
  const acceptedCount = result.has(1) ? integer(result.get(1)) : 0
  requireWire(acceptedCount >= 0 && acceptedCount <= submittedCount)
  const statuses = positions(result.get(2), channel, acceptedCount)
  const remainingCapacity = result.has(4) ? integer(result.get(4)) : 0
  const cookie = result.get(5)
  requireWire(!cookie || cookie.type === 'Long' || cookie.type === 'null')
  const status = enumName(result.get(6), 541)
  const topicFull = status === 'TopicFull'
  requireWire(topicFull || (status === 'Retry' && acceptedCount < submittedCount) ||
    (status === 'Success' && acceptedCount === submittedCount))
  while (statuses.length < submittedCount) statuses.push({ status: 'unreported' })
  return { channel, submittedCount, acceptedCount, confirmedCount: acceptedCount, remainingCapacity,
    topicFull, successful: status === 'Success', statuses }
}

// PageElement uses FMT_BIN_DECO with VALUE and RSVD_1. Its metadata is
// packed integers without POF type tags. Only the value is application POF.
class Decoration {
  private offset = 0

  constructor (private readonly bytes: Buffer) {}

  number (bits = 32) {
    const first = this.bytes[this.offset++]
    requireWire(first !== undefined && !(first & 64))
    let n = BigInt(first & 63)
    let b = first
    for (let shift = 6; b & 128; shift += 7) {
      b = this.bytes[this.offset++]
      requireWire(shift < bits - 1 && b !== undefined && b !== 0)
      n |= BigInt(b & 127) << BigInt(shift)
    }
    requireWire(n < (BigInt(1) << BigInt(bits - 1)))
    return n
  }

  blob () {
    const size = Number(this.number())
    const start = this.offset
    this.offset += size
    requireWire(this.offset <= this.bytes.length)
    return this.bytes.subarray(start, this.offset)
  }

  end () { requireWire(this.offset === this.bytes.length) }
}

function element (row: PofValue) {
  requireWire(row.type === 'Binary' && row.value[0] === 18 && row.value[1] === 0x41)
  const packet = new Decoration(Buffer.from(row.value.subarray(2)))
  const frame = new PofFrame(packet.blob())
  const meta = new Decoration(packet.blob())
  packet.end()
  const channel = Number(meta.number())
  const at = Object.freeze({ page: meta.number(64), offset: Number(meta.number()) })
  const timestamp = new Date(Number(meta.number(64)))
  requireWire(Number.isFinite(timestamp.getTime()))
  meta.end()
  return { channel, position: at, timestamp, frame }
}

export function received (value: PofValue, limit: number) {
  const result = record(value, 546, [0, 2, 3])
  const rows = result.get(0)
  requireWire(rows?.type === 'UniformCollection' && rows.elementType === 'Binary' && rows.value.length <= limit)
  const last = new Map<number, TopicPosition>()
  requireWire(enumName(result.get(2), 545) === 'Success')
  const head = position(result.get(3))
  requireWire(head.page === BigInt(-1) && head.offset === 0x7fffffff)
  return rows.value.map(row => {
    const item = element(row)
    ordered(item.position, last.get(item.channel))
    last.set(item.channel, item.position)
    return item
  })
}

function rejection (value: Field) {
  const error = record(value, 0, [0, 1, 2, 3])
  text(error.get(0))
  text(error.get(1))
  const stack = error.get(2)
  requireWire(stack?.type === 'UniformCollection' && stack.elementType === 'String' &&
    stack.value.length <= 1024 && error.get(3)?.type === 'null')
  return 'Extend commit rejected'
}

export function committed (value: PofValue, channel: number, at: TopicPosition): CommitResult {
  const [response, next] = array(value, 2)
  const fields = record(response, 582, [0, 1, 2, 3], 1)
  const p = position(fields.get(1))
  requireWire(integer(fields.get(0)) === channel && at.page === p.page && at.offset === p.offset)
  const status = enumName(fields.get(2), 583)
  const successful = status === 'Committed' || status === 'AlreadyCommitted'
  requireWire(successful || status === 'Rejected' || status === 'Unowned' || status === 'NothingToCommit')
  const err = fields.get(3)
  const error = status === 'Rejected' && err?.type !== 'null' ? rejection(err) : undefined
  requireWire(!!error || err?.type === 'null')
  return { channel, position: p, status, successful, head: position(next), error }
}
