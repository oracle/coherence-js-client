/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { EventEmitter } from 'node:events'
import { notify } from './events'
import type { MessageCodec } from './v1/message-codec'
import type { Session } from './session'
import { pack, unpack, type Payload } from './v1/protocol'
import { acknowledgement, publication, topic } from './v1/publication'
import { MAX_BUFFERED_BYTES, MAX_PENDING, RequestError } from './v1/transport'
import { budget, type Budget, watch, TopicStream } from './v1/topic-stream'
import { type Subscriber, type SubscriberOptions, TopicSubscriber, subscriberEvent } from './topic-subscriber'

/** The deadline is absolute Unix time in milliseconds or a Date. */
export interface TopicOptions {
  signal?: AbortSignal
  deadline?: number | Date
}

export interface PublishOptions extends TopicOptions {
  /** Zero-based channel. Defaults to the publisher's channel, initially zero. */
  channel?: number
}

/** A position within a single channel. */
export interface TopicPosition {
  readonly page: bigint
  readonly offset: number
}

/** One result per input, in submission order. Only an accepted value has a confirmed position. */
export type PublishStatus =
  | { status: 'accepted', position: TopicPosition }
  | { status: 'error', message: string, detail?: Buffer }
  | { status: 'unreported' }

export interface PublishResult {
  readonly channel: number
  readonly submittedCount: number
  /** Server-reported count. The Java proxy can include explicit error slots. */
  readonly acceptedCount: number
  /** Number of values with a confirmed position. */
  readonly confirmedCount: number
  readonly remainingCapacity: number
  readonly topicFull: boolean
  /** True only when all positions were confirmed and the topic did not report backpressure. */
  readonly successful: boolean
  readonly statuses: readonly PublishStatus[]
}

export interface Publisher<V> {
  readonly publisherId: bigint
  readonly channel: number
  readonly channelCount: number
  /** Server's batch size hint in bytes. */
  readonly maxBatchSize: bigint
  readonly closed: boolean
  publish (value: V, options?: PublishOptions): Promise<PublishResult>
  /** Send one ordered batch to one channel. Inspect statuses even on a partial acknowledgement. */
  publishBatch (values: readonly V[], options?: PublishOptions): Promise<PublishResult>
  /** Drain accepted calls, then close only this publisher. */
  close (options?: TopicOptions): Promise<void>
}

export type TopicLifecycleEvent = 'released' | 'destroyed'

/** A shared topic handle in one session scope. */
export interface NamedTopic<V> {
  readonly name: string
  readonly active: boolean
  readonly released: boolean
  readonly destroyed: boolean
  createPublisher (options?: PublishOptions): Promise<Publisher<V>>
  /** Create a durable group before publishing messages that it should retain. */
  ensureSubscriberGroup (group: string, options?: TopicOptions): Promise<void>
  getSubscriberGroups (options?: TopicOptions): Promise<ReadonlySet<string>>
  getRemainingMessages (group: string, options?: TopicOptions): Promise<number>
  /** Delete the durable group and its retention state for all members. */
  destroySubscriberGroup (group: string, options?: TopicOptions): Promise<void>
  /** Omit the group for an anonymous subscription. Receiving never commits. */
  createSubscriber (options?: SubscriberOptions): Promise<Subscriber<V>>
  /** Close this handle and its children locally. */
  release (): Promise<void>
  /** Destroy the remote topic and await the matching acknowledgement. */
  destroy (options?: TopicOptions): Promise<void>
  on (event: TopicLifecycleEvent, listener: (handle: this) => void): this
  once (event: TopicLifecycleEvent, listener: (handle: this) => void): this
  off (event: TopicLifecycleEvent, listener: (handle: this) => void): this
}

const google = 'google.protobuf.'

function checkGroup (group: string): void {
  if (typeof group !== 'string' || !group.trim()) throw new TypeError('A subscriber group name is required')
}

function checkChannel (channel: number, count = 0x7fffffff): void {
  if (!Number.isInteger(channel) || channel < 0 || channel >= count) throw new RangeError('Invalid publisher channel')
}

interface PublisherInfo {
  proxyId: number
  publisherId: string
  channelCount: number
  maxBatchSize: string
}

interface Submission {
  channel: number
  count: number
  payload: Payload
  options: Budget
  result: PromiseWithResolvers<PublishResult>
  cleanup: () => void
}

class TopicPublisher<V> implements Publisher<V> {
  readonly publisherId: bigint
  readonly channelCount: number
  readonly maxBatchSize: bigint
  private readonly waiting = new Set<Submission>()
  private bytes = 0
  private busy = false
  private closing?: Promise<void>
  private draining?: PromiseWithResolvers<void>
  private retired = false

  constructor (private readonly parent: TopicClient<V>, private readonly stream: TopicStream,
               private readonly info: PublisherInfo, readonly channel: number) {
    this.publisherId = BigInt(info.publisherId)
    this.channelCount = info.channelCount
    this.maxBatchSize = BigInt(info.maxBatchSize)
    stream.publisherProxyId = info.proxyId
    stream.onRetire = () => this.retire()
  }

  get closed (): boolean { return this.retired || this.stream.closed }

  publish (value: V, options?: PublishOptions): Promise<PublishResult> {
    return this.publishBatch([value], options)
  }

  private check (): void {
    if (this.closed || this.closing || !this.parent.active) throw new Error('Publisher is closed')
    if (this.waiting.size + Number(this.busy) >= MAX_PENDING) throw new Error('Too many pending publications')
  }

  async publishBatch (values: readonly V[], options: PublishOptions = {}): Promise<PublishResult> {
    this.check()
    const limits = budget(this.parent.session, 'Publish', options)
    const { channel = this.channel } = options
    checkChannel(channel, this.channelCount)
    const count = values?.length
    const payload = publication(channel, values, this.stream.codec)
    this.check() // Serialization may run application code.
    limits.signal?.throwIfAborted()
    if (this.bytes + payload.value.length > MAX_BUFFERED_BYTES) throw new RangeError('Publisher buffer limit exceeded')
    const result = Promise.withResolvers<PublishResult>()
    const item: Submission = { channel, count, payload, options: limits, result,
      cleanup: watch('Publish', limits, error => this.remove(item, error)) }
    this.bytes += payload.value.length
    this.waiting.add(item)
    this.advance()
    return result.promise
  }

  private remove (item: Submission, error: unknown): void {
    if (!this.waiting.delete(item)) return
    item.cleanup()
    this.bytes -= item.payload.value.length
    item.result.reject(error)
  }

  // Only dispatch the next batch after the previous request's own terminal.
  // Waiting calls own their encoded bytes and can time out before dispatch.
  private advance (): void {
    if (this.busy) return
    const item = this.waiting.values().next().value
    if (!item) {
      this.draining?.resolve()
      if (this.retired && !this.closing) this.stream.close()
      return
    }
    this.waiting.delete(item)
    item.cleanup()
    this.busy = true
    void this.send(item)
  }

  private async send (item: Submission): Promise<void> {
    try {
      const reply = await this.stream.request('Publish', this.info.proxyId, item.payload, item.options)
      item.result.resolve(acknowledgement(reply?.message, item.channel, item.count))
    } catch (error) {
      item.result.reject(error)
    } finally {
      this.bytes -= item.payload.value.length
      this.busy = false
      this.advance()
    }
  }

  retire (): void {
    this.retired = true
    this.draining?.reject(new Error('Publisher retired while draining'))
    for (const item of this.waiting) this.remove(item, new Error('Publisher is closed'))
    this.advance()
  }

  async close (options: TopicOptions = {}): Promise<void> {
    if (this.closed) return
    if (this.closing) return this.closing
    const limits = budget(this.parent.session, 'DestroyPublisher', options)
    this.closing = this.finish(limits)
    return this.closing
  }

  private async finish (limits: Budget): Promise<void> {
    const drain = this.draining = Promise.withResolvers<void>()
    const stop = watch('DestroyPublisher', limits, drain.reject)
    try {
      this.advance()
      await drain.promise
      if (!this.closed) await this.stream.destroy('Publisher', this.info.proxyId, limits)
    } finally {
      stop()
      this.stream.close()
    }
  }
}

class TopicClient<V> extends EventEmitter implements NamedTopic<V> {
  private readonly stream: TopicStream
  private readonly children = new Set<TopicStream>()
  private openingChildren = 0
  private readonly deleting = new Set<string>()
  private state: 'opening' | 'active' | 'destroying' | 'destroyed' | 'released' = 'opening'
  private readonly waiters = new Set<PromiseWithResolvers<NamedTopic<V>>>()

  constructor (readonly name: string, readonly session: Session, private readonly scope: string,
               codec: MessageCodec, private readonly remove: () => void, closed: () => void) {
    super()
    this.stream = new TopicStream(session, scope, codec, () => this.deactivated(), () => {
      this.retire('released')
      closed()
    })
  }

  get active (): boolean { return this.state === 'active' }
  get released (): boolean { return this.state === 'released' }
  get destroyed (): boolean { return this.state === 'destroyed' }

  async acquire (options: Budget): Promise<NamedTopic<V>> {
    if (this.state !== 'opening') throw new Error('Topic is no longer active')
    const waiter = Promise.withResolvers<NamedTopic<V>>()
    this.waiters.add(waiter)
    const stop = watch('EnsureTopic', options, error => {
      if (!this.waiters.delete(waiter)) return
      waiter.reject(error)
      if (!this.waiters.size) this.shutdown()
    })
    if (this.waiters.size === 1) void this.open()
    try {
      return await waiter.promise
    } finally {
      stop()
    }
  }

  private async open (): Promise<void> {
    try {
      // Each caller owns its deadline. The final departing caller closes the stream.
      await this.stream.ensure(this.name, { deadline: Infinity })
      if (this.stream.closed) throw new Error('Topic retired while opening')
      this.state = 'active'
      for (const waiter of this.waiters) waiter.resolve(this)
    } catch (error) {
      for (const waiter of this.waiters) waiter.reject(error)
      this.shutdown()
    } finally {
      this.waiters.clear()
    }
  }

  private check (): void {
    if (!this.active) throw new Error('Topic is no longer active: ' + this.name)
  }

  private checkGroup (group: string): void {
    this.check()
    checkGroup(group)
    if (this.deleting.has(group)) throw new Error('Subscriber group deletion in progress')
  }

  async ensureSubscriberGroup (group: string, options: TopicOptions = {}): Promise<void> {
    this.checkGroup(group)
    const payload = pack(topic + 'EnsureSubscriberGroupRequest', { subscriberGroup: group })
    unpack(google + 'Empty', await this.stream.topicRequest('EnsureSubscriberGroup', payload, options))
  }

  async getSubscriberGroups (options: TopicOptions = {}): Promise<ReadonlySet<string>> {
    this.check()
    const name = pack(google + 'StringValue', { value: this.name })
    const reply = await this.stream.request('GetSubscriberGroups', undefined, name, options)
    return new Set(unpack<{ values: string[] }>('coherence.common.v1.CollectionOfStringValues', reply?.message).values)
  }

  async getRemainingMessages (group: string, options: TopicOptions = {}): Promise<number> {
    this.checkGroup(group)
    const payload = pack(topic + 'GetRemainingMessagesRequest', { subscriberGroup: group })
    const reply = await this.stream.topicRequest('GetRemainingMessages', payload, options)
    return unpack<{ value: number }>(google + 'Int32Value', reply).value
  }

  async destroySubscriberGroup (group: string, options: TopicOptions = {}): Promise<void> {
    this.checkGroup(group)
    this.deleting.add(group)
    try {
      const name = pack(google + 'StringValue', { value: group })
      unpack(google + 'Empty', await this.stream.topicRequest('DestroySubscriberGroup', name, options))
      for (const child of this.children) {
        if (child.subscriberGroup === group) child.close(new Error('Subscriber group destroyed'))
      }
    } finally {
      this.deleting.delete(group)
    }
  }

  async createSubscriber (options: SubscriberOptions = {}): Promise<Subscriber<V>> {
    const { group, completeOnEmpty = false } = options
    if (group !== undefined) this.checkGroup(group)
    if (typeof completeOnEmpty !== 'boolean') throw new TypeError('Expected boolean completeOnEmpty')
    const payload = pack(topic + 'EnsureSimpleSubscriberRequest', { topic: this.name, subscriberGroup: group, completeOnEmpty })
    return this.openChild('EnsureSimpleSubscriber', payload, options, (stream, message) => {
      const info = unpack<{ proxyId: number }>(topic + 'EnsureSubscriberResponse', message)
      if (!info.proxyId) throw new Error('Invalid subscriber proxy')
      return new TopicSubscriber(this, stream, info.proxyId, group, completeOnEmpty)
    }, group)
  }

  async createPublisher (options: PublishOptions = {}): Promise<Publisher<V>> {
    const { channel = 0 } = options
    checkChannel(channel)
    const payload = pack(topic + 'EnsurePublisherRequest', { topic: this.name })
    return this.openChild('EnsurePublisher', payload, options, (stream, message) => {
      const info = unpack<PublisherInfo>(topic + 'EnsurePublisherResponse', message)
      if (!info.proxyId || info.channelCount <= 0) throw new Error('Invalid publisher proxy')
      checkChannel(channel, info.channelCount)
      return new TopicPublisher(this, stream, info, channel)
    })
  }

  private async openChild<C extends { retire (): void }> (
    operation: 'EnsurePublisher' | 'EnsureSimpleSubscriber', payload: Payload, options: TopicOptions,
    bind: (stream: TopicStream, reply?: Payload) => C, group?: string
  ): Promise<C> {
    this.check()
    if (this.openingChildren >= MAX_PENDING) throw new Error('Too many pending topic children')
    const limits = budget(this.session, operation, options)
    let child: C | undefined
    const stream = new TopicStream(this.session, this.scope, this.stream.codec, () => this.deactivated(), () => {
      this.children.delete(stream)
      child?.retire()
    })
    if (operation === 'EnsureSimpleSubscriber') {
      stream.subscriberGroup = group
      stream.onSubscriberEvent = (_, type) => subscriberEvent(stream, type)
    }
    this.children.add(stream)
    this.openingChildren++
    try {
      await stream.ensure(this.name, limits)
      this.check()
      if (group !== undefined) this.checkGroup(group)
      const reply = await stream.request(operation, undefined, payload, limits)
      this.check()
      if (stream.closed) throw new Error('Topic child retired while opening')
      child = bind(stream, reply?.message)
      return child
    } catch (error) {
      stream.close()
      throw error
    } finally {
      this.openingChildren--
    }
  }

  async release (): Promise<void> {
    if (this.active) this.shutdown()
  }

  async destroy (options: TopicOptions = {}): Promise<void> {
    this.check()
    const limits = budget(this.session, 'DestroyTopic', options)
    this.state = 'destroying'
    try {
      await this.stream.destroy('Topic', this.name, limits)
      this.retire('destroyed')
    } catch (error) {
      if (error instanceof RequestError && this.state === 'destroying') this.state = 'active'
      throw error
    } finally {
      if (!this.active) this.shutdown()
    }
  }

  private deactivated (): void {
    if (this.destroyed || this.released) return
    const awaitingReply = this.state === 'destroying'
    this.retire('destroyed')
    // An ID-zero event can precede either terminal of our own DestroyTopic.
    if (!awaitingReply) this.shutdown()
  }

  private retire (state: TopicLifecycleEvent): void {
    if (this.destroyed || this.released) return
    this.state = state
    this.remove()
    for (const child of this.children) child.close()
    notify(this, state, this)
  }

  shutdown (): void {
    this.stream.close()
  }
}

/** @internal The session retains draining generations until their last terminal. */
export class Topics {
  private readonly handles = new Map<string, TopicClient<unknown>>()
  private readonly generations = new Set<TopicClient<unknown>>()
  private opening = 0

  constructor (private readonly session: Session, private readonly codec: MessageCodec) {}

  async get<V> (name: string, options: TopicOptions): Promise<NamedTopic<V>> {
    if (typeof name !== 'string' || !name.trim()) throw new TypeError('A topic name is required')
    const limits = budget(this.session, 'EnsureTopic', options)
    const scope = this.session.scope
    const key = JSON.stringify([scope, name])
    let handle = this.handles.get(key)
    if (handle?.active) return handle as NamedTopic<V>
    if (this.opening >= MAX_PENDING) throw new Error('Too many pending topic acquisitions')
    if (!handle) {
      const current = new TopicClient(name, this.session, scope, this.codec, () => {
        if (this.handles.get(key) === current) this.handles.delete(key)
      }, () => this.generations.delete(current))
      this.handles.set(key, current)
      this.generations.add(current)
      handle = current
    }
    this.opening++
    try {
      return await handle.acquire(limits) as NamedTopic<V>
    } finally {
      this.opening--
    }
  }

  close (): void {
    for (const handle of this.generations) handle.shutdown()
  }
}
