/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { PublishResult, PublishStatus } from '../named-topic'
import { util } from '../util'
import { pack, unpack, type Payload } from './protocol'
import { MAX_BUFFERED_BYTES } from './transport'

export const topic = 'coherence.topic.v1.'

interface ValueStatus {
  state: 'position' | 'error'
  position?: { position?: Payload }
  error?: { message: string, error?: Buffer }
}

interface Ack {
  channel: number
  status: 'Success' | 'TopicFull'
  remainingCapacity: number
  acceptedCount: number
  valueStatus: ValueStatus[]
}

function status (row: ValueStatus): PublishStatus {
  if (row.state === 'error' && row.error) {
    return { status: 'error', message: row.error.message, detail: row.error.error }
  }
  if (row.state !== 'position') throw new Error('Missing publish status')
  const value = unpack<{ page: string, offset: number }>(topic + 'PagedPosition', row.position?.position)
  const page = BigInt(value.page)
  if (page < 0 || value.offset < 0) throw new Error('Invalid publish position')
  return { status: 'accepted', position: { page, offset: value.offset } }
}

export function acknowledgement (payload: Payload | undefined, channel: number, submittedCount: number): PublishResult {
  const ack = unpack<Ack>(topic + 'PublishResult', payload)
  if (ack.channel !== channel || (ack.status !== 'Success' && ack.status !== 'TopicFull')) {
    throw new Error('Invalid publish channel or status')
  }
  const { acceptedCount, remainingCapacity, valueStatus } = ack
  // Java TopicHelper emits exactly acceptedCount slots, including explicit
  // errors. Count only positions when reporting confirmed publications.
  if (acceptedCount !== valueStatus.length || acceptedCount > submittedCount) {
    throw new Error('Inconsistent publish count')
  }
  const statuses = valueStatus.map(status)
  const confirmedCount = statuses.filter(s => s.status === 'accepted').length
  while (statuses.length < submittedCount) statuses.push({ status: 'unreported' })
  const topicFull = ack.status === 'TopicFull'
  return { channel, submittedCount, acceptedCount, confirmedCount, remainingCapacity, topicFull,
    successful: !topicFull && confirmedCount === submittedCount, statuses }
}

export function publication (channel: number, batch: readonly unknown[]): Payload {
  if (!Array.isArray(batch) || !batch.length || batch.length > 65536) {
    throw new RangeError('A publish batch requires 1 to 65536 values')
  }
  const codec = util.SerializerRegistry.instance().serializer('json')
  const nullValue = codec.serialize(null)
  const values: Buffer[] = []
  let size = 0
  const count = batch.length
  for (let i = 0; i < count; ++i) {
    const item = batch[i]
    if (item == null) throw new TypeError('Cannot publish null or undefined')
    const bytes = codec.serialize(item)
    if (bytes.equals(nullValue)) throw new TypeError('Cannot publish JSON null')
    size += bytes.length
    if (size > MAX_BUFFERED_BYTES) throw new RangeError('Publish batch exceeds buffer limit')
    values.push(bytes)
  }
  return pack(topic + 'PublishRequest', { channel, values })
}
