/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { setTimeout as delay } from 'node:timers/promises'
import type { Publisher, PublishOptions, TopicOptions } from '../../named-topic'
import type { CommitResult, Subscriber, TopicElement } from '../../topic-subscriber'
import type { MessageCodec } from '../../v1/message-codec'
import { binary, maxFrame } from './protocol'
import { budget, Serial } from './serial'
import { TopicChannel } from './topic-channel'
import { committed, commitFields, empty, int, maxBatch, owned, published, received } from './topic-wire'

export function checkChannel (channel: number, count = 0x7fffffff) {
  if (!Number.isInteger(channel) || channel < 0 || channel >= count) throw new RangeError('Invalid publisher channel')
}

export class NativePublisher<V> implements Publisher<V> {
  readonly publisherId: bigint
  readonly channelCount: number
  readonly maxBatchSize: bigint
  private buffered = 0
  private closing?: Promise<void>

  constructor (private readonly link: TopicChannel, private readonly codec: MessageCodec, readonly channel: number) {
    const info = link.info.publisher!
    checkChannel(channel, info.channelCount)
    this.publisherId = info.publisherId
    this.channelCount = info.channelCount
    this.maxBatchSize = info.maxBatchSize
  }

  get closed () { return this.link.closed.aborted }

  publish (value: V, options?: PublishOptions) { return this.publishBatch([value], options) }

  private check () {
    if (this.closed || this.closing) throw new Error('Publisher is closed')
  }

  async publishBatch (values: readonly V[], options: PublishOptions = {}) {
    this.check()
    const limit = budget(this.link.timeout, options)
    const { channel = this.channel } = options
    checkChannel(channel, this.channelCount)
    if (!Array.isArray(values) || !values.length || values.length > maxBatch) {
      throw new RangeError('A publish batch requires 1 to 65536 values')
    }
    // Snapshot the sequence before any value encoder can change later slots.
    let bytes = 0
    const batch = Array.from({ length: values.length }, (_, i) => values[i]).map(value => {
      const frame = this.codec.encode(value)
      bytes += frame.length
      if (bytes > maxFrame || BigInt(bytes) > this.maxBatchSize) throw new RangeError('Extend topic batch too large')
      return binary(frame)
    })
    this.check()
    if (bytes + this.buffered > maxFrame) throw new RangeError('Publisher buffer limit exceeded')
    this.buffered += bytes
    try {
      return await this.link.run(limit, send => send(7, [
        [10, int(channel)], [11, { type: 'UniformCollection', elementType: 'Binary', value: batch }]
      ], value => published(value, channel, batch.length), true))
    } finally {
      this.buffered -= bytes
    }
  }

  async close (options?: TopicOptions) {
    if (this.closing) return this.closing
    if (this.closed) return
    // An empty turn drains all previously admitted publications.
    this.closing = this.link.run(budget(this.link.timeout, options), async () => {}).finally(() => this.link.close())
    return this.closing
  }
}

/** The public element itself is the receipt. A new allocation of the
 * same numeric channel never restores an earlier assignment token. */
export class NativeSubscriber<V> implements Subscriber<V> {
  private readonly receipts = new WeakMap<TopicElement<V>, symbol>()
  private readonly assignments = new Map<number, symbol>()
  private readonly receives = new Serial()

  constructor (private readonly link: TopicChannel, private readonly codec: MessageCodec,
               readonly group: string | undefined, readonly completeOnEmpty: boolean) {
    link.onAssignment = channels => this.restrict(channels)
  }

  get closed () { return this.link.closed.aborted }

  private restrict (channels: Set<number>) {
    for (const ch of this.assignments.keys()) if (!channels.has(ch)) this.assignments.delete(ch)
  }

  private token (channel: number) {
    const token = this.assignments.get(channel) ?? Symbol()
    this.assignments.set(channel, token)
    return token
  }

  private readonly allocation = (value: Parameters<typeof owned>[0]) => {
    const channels = owned(value)
    // Anonymous subscribers have no group assignment to query.
    if (this.group !== undefined) this.restrict(channels)
    return channels
  }

  async getOwnedChannels (options?: TopicOptions) {
    return this.link.run(budget(this.link.timeout, options), send => send(13, [], this.allocation))
  }

  async heartbeat (options?: TopicOptions) {
    return this.link.run(budget(this.link.timeout, options), send => send(24, [], empty))
  }

  async receive (options?: TopicOptions) {
    const rows = await this.receiveBatch(1, options)
    return rows[0] ?? null
  }

  async receiveBatch (maxMessages: number, options?: TopicOptions) {
    if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > maxBatch) {
      throw new RangeError('Expected a receive limit of 1 to 65536 messages')
    }
    const limit = AbortSignal.any([budget(this.link.timeout, options), this.link.closed])
    return this.receives.run(limit, async () => {
      let pause = 25
      for (;;) {
        // Handle assignments and replies in wire order. A revocation can be
        // in the very same TCP read, before application decoding begins.
        const rows = await this.link.run(limit, send => send(26, [[11, int(maxMessages)]], value =>
          received(value, maxMessages).map(row => ({ ...row, token: this.token(row.channel) }))))
        if (rows.length || this.completeOnEmpty) {
          try {
            return rows.map(({ channel, position, timestamp, frame, token }) => {
              const value = this.codec.decode<V>(frame.toBuffer())
              const element = Object.freeze({ channel, position, timestamp, value })
              this.receipts.set(element, token)
              return element
            })
          } catch (error) {
            this.link.close()
            throw error
          }
        }
        // Only a confirmed empty read permits another request. Do not hold
        // the wire gate while idle, so heartbeats and commits can proceed.
        await delay(pause, undefined, { signal: limit })
        pause = Math.min(500, pause * 2)
      }
    })
  }

  async commit (element: TopicElement<V>, options?: TopicOptions): Promise<CommitResult> {
    const token = this.receipts.get(element)
    if (!token) throw new TypeError('Expected an element received by this subscriber')
    const { channel, position } = element
    const current = () => this.assignments.get(channel) === token
    const unowned: CommitResult = { channel, position, status: 'Unowned', successful: false }
    return this.link.run(budget(this.link.timeout, options), async send => {
      if (!current()) return unowned
      if (this.group !== undefined) await send(13, [], this.allocation)
      if (!current()) return unowned
      return send(17, commitFields(channel, position), value => {
        const reply = committed(value, channel, position)
        if (!current()) return unowned
        if (reply.status === 'Unowned') this.assignments.delete(channel)
        return reply
      }, true)
    })
  }

  async close (options?: TopicOptions) {
    if (this.closed) return
    budget(this.link.timeout, options)
    this.link.close()
  }
}
