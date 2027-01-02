/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { randomInt } from 'node:crypto'
import { crc32 } from 'node:zlib'
import type { QueueOfferResult } from '../../named-queue'
import { PofSerializer, type PofValue } from '../../pof'
import { PofFrame } from '../../pof-frame'
import { decorate } from './keys'
import { invoke, millis, record } from './operations'
import { binary, requireWire, type Fields } from './protocol'

// SimpleNamedMapQueue and SimpleNamedMapDeque share these system POF
// registrations. QueueKey IDs select the end. Storage assigns the index.
const wire = new PofSerializer()
const tail = -(BigInt(1) << BigInt(63))
const head = -tail - BigInt(1)
const simple = wire.serialize({ type: 'Boolean', value: false })

export function queueKey (name: string, position: bigint) {
  // getAssociatedKey returns a boxed Integer, including for compact-sized
  // hashes. Do not run the session's application key callback on QueueKey.
  const hash: PofValue = { type: 'Integer', value: ~crc32(Buffer.from(name, 'utf8')) }
  const key = record(840, hash, { type: 'Long', value: position })
  return decorate(wire.serialize(key), wire.serialize(hash)).routed
}

function processor (typeId: number, version = 1, fields: Fields = []): PofValue {
  return { type: 'UserType', typeId, version, fields }
}

// MaybePagedQueueProcessor returns true for paged and null for unknown.
// Only an explicit framed Boolean false identifies a simple ordered index.
export function probe (name: string) {
  return invoke(queueKey(name, head), processor(792), data => simple.equals(data))
}

function result (bytes: Buffer, typeId: number) {
  const value = wire.deserialize(bytes)
  requireWire(value.type === 'UserType' && value.typeId === typeId && value.version === 1)
  const [first, second] = value.fields
  requireWire(first?.[0] === 0 && first[1].type === 'Long')
  requireWire(!second || (value.fields.length === 2 && second[0] === 1))
  return { index: first[1].value, item: second?.[1] }
}

export function offered (bytes: Buffer): QueueOfferResult {
  const { index, item } = result(bytes, 841)
  requireWire(item?.type === 'Integer' || item?.type === 'Compact')
  if (item.value === 2) return { succeeded: false, reason: 'capacity' }
  // RESULT_FAILED_RETRY is a refusal. Never resend the operation.
  if (item.value === 3) return { succeeded: false, reason: 'rejected' }
  requireWire(item.value === 1 && index !== tail)
  return { succeeded: true, index }
}

export function offer (name: string, prepend: boolean, value: Buffer, ttl: number) {
  const fields: Fields = [[0, binary(value)], [1, { type: 'null' }]]
  if (ttl !== 0) fields.push([2, millis(ttl)])
  const hint = BigInt(randomInt(1, 0x80000000))
  return invoke(queueKey(name, prepend ? -hint : hint), processor(845, 2, fields), offered)
}

export function element (bytes: Buffer) {
  const { index, item } = result(bytes, 842)
  if (index === tail) {
    requireWire(!item)
    return null
  }
  requireWire(item?.type === 'Binary' && item.value[1] !== 0x64)
  return new PofFrame(item.value)
}

export function read (name: string, last: boolean, remove: boolean) {
  return invoke(queueKey(name, last ? tail : head), processor(remove ? 844 : 846), element)
}
