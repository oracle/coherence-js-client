/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { NamedTopic, TopicOptions, TopicPosition } from './named-topic'
import type { Session } from './session'
import { util } from './util'
import { pack, unpack, type Payload } from './v1/protocol'
import { topic } from './v1/publication'
import { budget, type Budget, type TopicStream, watch } from './v1/topic-stream'
import { MAX_PENDING } from './v1/transport'

export interface SubscriberOptions extends TopicOptions {
  /** Omit for an anonymous subscription without durable group state. */
  group?: string
  /** Return an empty result immediately when the proxy reports no values. Defaults to false. */
  completeOnEmpty?: boolean
}

export interface TopicElement<V> {
  readonly value: V
  readonly channel: number
  readonly position: TopicPosition
  /** Server publication time, with JavaScript millisecond precision. */
  readonly timestamp: Date
}

export type CommitStatus = 'Committed' | 'AlreadyCommitted' | 'Rejected' | 'Unowned' | 'NothingToCommit'

export interface CommitResult {
  readonly status: CommitStatus
  readonly channel: number
  readonly position?: TopicPosition
  readonly head?: TopicPosition
  readonly error?: string
  /** Only a matching Committed or AlreadyCommitted reply without an error confirms progress. */
  readonly successful: boolean
}

export interface Subscriber<V> {
  readonly group?: string
  readonly completeOnEmpty: boolean
  readonly closed: boolean
  /** Receive one element. An empty nonblocking read returns null. */
  receive (options?: TopicOptions): Promise<TopicElement<V> | null>
  /** Receive up to maxMessages without committing. The batch can span channels. */
  receiveBatch (maxMessages: number, options?: TopicOptions): Promise<readonly TopicElement<V>[]>
  /** Commit through this delivery on its channel. Only elements from this subscriber are valid. */
  commit (element: TopicElement<V>, options?: TopicOptions): Promise<CommitResult>
  /** Return a snapshot of the current assignment. Ownership can change after this call. */
  getOwnedChannels (options?: TopicOptions): Promise<ReadonlySet<number>>
  heartbeat (options?: TopicOptions): Promise<void>
  /** Stop receiving. Closing never commits or deletes the group. */
  close (options?: TopicOptions): Promise<void>
}

const google = 'google.protobuf.'
type Position = { position?: Payload }
type Delivery = {
  channel: number
  position?: Position
  value: Buffer
  timestamp?: { seconds: string, nanos: number }
}

type CommitReply = {
  status: CommitStatus
  channel: number
  position?: Position
  head?: Position
  error?: { message: string }
}

function position (value?: Position): TopicPosition {
  const raw = unpack<{ page: string, offset: number }>(topic + 'PagedPosition', value?.position)
  return Object.freeze({ page: BigInt(raw.page), offset: raw.offset })
}

function commitResult (payload: Payload | undefined, element: TopicElement<unknown>): CommitResult {
  const reply = unpack<CommitReply>(topic + 'CommitResponse', payload)
  const { status, channel } = reply
  const at = reply.position ? position(reply.position) : undefined
  const head = reply.head ? position(reply.head) : undefined
  const confirmed = status === 'Committed' || status === 'AlreadyCommitted'
  if (!confirmed && status !== 'Rejected' && status !== 'Unowned' && status !== 'NothingToCommit') {
    throw new Error('Unknown commit result')
  }
  if (confirmed && (channel !== element.channel || at?.page !== element.position.page || at.offset !== element.position.offset)) {
    throw new Error('Mismatched commit acknowledgement')
  }
  return { status, channel, position: at, head, error: reply.error?.message, successful: confirmed && !reply.error }
}

function delivery<V> (row: Delivery): TopicElement<V> {
  const at = position(row.position)
  if (row.channel < 0 || at.page < 0 || at.offset < 0) throw new Error('Invalid delivery channel or position')
  const time = row.timestamp
  if (!time || time.nanos < 0 || time.nanos >= 1e9) throw new Error('Invalid delivery timestamp')
  const timestamp = new Date(Number(time.seconds) * 1000 + Math.floor(time.nanos / 1e6))
  if (Number.isNaN(timestamp.getTime())) throw new Error('Invalid delivery timestamp')
  const value = util.SerializerRegistry.instance().serializer('json').deserialize(row.value)
  if (value == null) throw new Error('Unexpected null topic element')
  return Object.freeze({ channel: row.channel, position: at, timestamp, value: value as V })
}

function decodeBatch<V> (payload: Payload | undefined, max: number): TopicElement<V>[] {
  const response = unpack<{ status: string, values: Delivery[] }>(topic + 'SimpleReceiveResponse', payload)
  const { status, values } = response
  if (status === 'ChannelExhausted' && !values.length) return []
  if (status !== 'ReceiveSuccess') throw new Error('Receive failed with status ' + status)
  if (values.length > max) throw new Error('Too many values in receive response')
  return values.map(row => delivery<V>(row))
}

/** @internal Terminal notifications can arrive before EnsureSimpleSubscriber completes. */
export function subscriberEvent (stream: TopicStream, type: string): void {
  switch (type) {
    case 'SubscriberGroupDestroyed':
    case 'SubscriberUnsubscribed':
    case 'SubscriberDestroyed':
    case 'SubscriberReleased':
    case 'SubscriberDisconnected':
      stream.close(new Error('Subscriber retired: ' + type))
  }
}

/** @internal */
export class TopicSubscriber<V> implements Subscriber<V> {
  private readonly receipts = new WeakSet<TopicElement<V>>()
  private readonly waiting = new Set<PromiseWithResolvers<void>>()
  private receiving = false
  private closing?: Promise<void>
  private wake?: () => void

  constructor (private readonly parent: NamedTopic<V> & { session: Session }, private readonly stream: TopicStream,
               private readonly id: number, readonly group: string | undefined, readonly completeOnEmpty: boolean) {
    stream.onSubscriberEvent = (target, type) => {
      // A notification is never the acknowledgement of DestroySubscriber.
      if (target !== this.id || this.closing) return
      if (type === 'SubscriberChannelAllocation' || type === 'SubscriberChannelPopulated') this.wake?.()
      else subscriberEvent(stream, type)
    }
  }

  get closed (): boolean { return this.stream.closed }

  private check (): void {
    if (this.closed || this.closing || !this.parent.active) throw new Error('Subscriber is closed')
  }

  async heartbeat (options?: TopicOptions): Promise<void> {
    this.check()
    const request = pack(google + 'BoolValue', { value: false })
    const reply = await this.stream.request('SubscriberHeartbeat', this.id, request, options)
    unpack(google + 'Empty', reply?.message)
  }

  async getOwnedChannels (options?: TopicOptions): Promise<ReadonlySet<number>> {
    this.check()
    const reply = await this.stream.request('GetOwnedChannels', this.id, undefined, options)
    const { values } = unpack<{ values: number[] }>('coherence.common.v1.CollectionOfInt32', reply?.message)
    if (values.some(channel => channel < 0)) throw new Error('Invalid owned channel')
    return new Set(values)
  }

  async commit (element: TopicElement<V>, options?: TopicOptions): Promise<CommitResult> {
    this.check()
    if (!this.receipts.has(element)) throw new TypeError('Expected an element received by this subscriber')
    const { page, offset } = element.position
    const at = pack(topic + 'PagedPosition', { page: page.toString(), offset })
    const payload = pack(topic + 'ChannelAndPosition', { channel: element.channel, position: { position: at } })
    const reply = await this.stream.request('CommitPosition', this.id, payload, options)
    return commitResult(reply?.message, element)
  }

  async receive (options?: TopicOptions): Promise<TopicElement<V> | null> {
    const rows = await this.receiveBatch(1, options)
    return rows[0] ?? null
  }

  async receiveBatch (maxMessages: number, options: TopicOptions = {}): Promise<readonly TopicElement<V>[]> {
    this.check()
    if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > 0x7fffffff) {
      throw new RangeError('Expected a positive int32 message count')
    }
    const limits = budget(this.parent.session, 'SimpleReceive', options)
    if (this.receiving) await this.waitForTurn(limits)
    this.receiving = true
    try {
      this.check()
      limits.signal?.throwIfAborted()
      return await this.read(pack(topic + 'SimpleReceiveRequest', { maxMessages }), maxMessages, limits)
    } finally {
      const next = this.waiting.values().next().value
      if (next) {
        this.waiting.delete(next)
        next.resolve()
      } else {
        this.receiving = false
      }
    }
  }

  // A queued caller can leave independently. No two SimpleReceive calls overlap.
  private async waitForTurn (limits: Budget): Promise<void> {
    if (this.waiting.size >= MAX_PENDING - 1) throw new Error('Too many pending receives')
    const waiter = Promise.withResolvers<void>()
    this.waiting.add(waiter)
    const stop = watch('SimpleReceive', limits, error => {
      if (this.waiting.delete(waiter)) waiter.reject(error)
    })
    try {
      await waiter.promise
    } finally {
      stop()
    }
  }

  private async read (payload: Payload, max: number, limits: Budget): Promise<TopicElement<V>[]> {
    // Some proxies finish an empty read even when completeOnEmpty is false.
    // Only a confirmed empty response allows another request.
    let delay = 25
    try {
      for (;;) {
        this.check()
        const reply = await this.stream.request('SimpleReceive', this.id, payload, limits)
        const rows = decodeBatch<V>(reply?.message, max)
        if (rows.length || this.completeOnEmpty) {
          for (const row of rows) this.receipts.add(row)
          return rows
        }
        await this.waitForData(delay, limits)
        delay = Math.min(500, delay * 2)
      }
    } catch (error) {
      // A dispatched receive can still consume a delivery after local cancellation.
      // Retire its private stream and never silently replay an uncertain read.
      this.stream.close()
      throw error
    }
  }

  private async waitForData (delay: number, limits: Budget): Promise<void> {
    this.check()
    const wait = Promise.withResolvers<void>()
    this.wake = wait.resolve
    const timer = setTimeout(wait.resolve, delay)
    const stop = watch('SimpleReceive', limits, wait.reject)
    try {
      await wait.promise
    } finally {
      stop()
      clearTimeout(timer)
      this.wake = undefined
    }
  }

  retire (): void {
    this.wake?.()
    for (const waiter of this.waiting) waiter.reject(new Error('Subscriber is closed'))
    this.waiting.clear()
  }

  async close (options: TopicOptions = {}): Promise<void> {
    if (this.closed) return
    if (this.closing) return this.closing
    const limits = budget(this.parent.session, 'DestroySubscriber', options)
    if (this.receiving) {
      this.stream.close()
      return
    }
    this.closing = this.stream.destroy('Subscriber', this.id, limits).finally(() => this.stream.close())
    return this.closing
  }
}
