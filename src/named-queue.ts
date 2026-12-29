/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { addAbortListener, EventEmitter } from 'node:events'
import { notify } from './events'
import type { Session } from './session'
import { util } from './util'
import { pack, unpack, type Payload, type Reply } from './v1/protocol'
import { alarm, MAX_PENDING, RequestError, Service, timeout } from './v1/transport'

const queue = 'coherence.concurrent.queue.v1.'
const google = 'google.protobuf.'
const queueKey = (scope: string, name: string) => JSON.stringify([scope, name])

/** The server-side queue implementation requested by Session.getQueue. */
export enum QueueType {
  FIFO = 'Queue',
  Paged = 'PagedQueue',
  Deque = 'Deque'
}

/** The deadline is an absolute date or Unix time in milliseconds. */
export interface QueueOptions {
  signal?: AbortSignal
  deadline?: number | Date
}

/** Successful offers carry the exact signed 64-bit index, which can be zero. */
export type QueueOfferResult = { succeeded: true, index: bigint } | { succeeded: false, reason: 'capacity' | 'rejected' }

export type QueueLifecycleEvent = 'released' | 'destroyed' | 'truncated'

/** A shared, non-blocking JSON queue handle in one session scope. */
export interface NamedQueue<V> {
  readonly name: string
  readonly type: QueueType
  readonly active: boolean
  readonly released: boolean
  readonly destroyed: boolean

  /** Append a non-null JSON value. A transport failure leaves the outcome unknown. */
  offerTail (value: V, options?: QueueOptions): Promise<QueueOfferResult>
  /** Return the first value without removing it, or null for an empty queue. */
  peekHead (options?: QueueOptions): Promise<V | null>
  /** Remove and return the first value, or null for an empty queue. */
  pollHead (options?: QueueOptions): Promise<V | null>
  size (options?: QueueOptions): Promise<number>
  isReady (options?: QueueOptions): Promise<boolean>
  isEmpty (options?: QueueOptions): Promise<boolean>
  clear (options?: QueueOptions): Promise<void>
  /** Retire the shared local handle and preserve the remote queue. */
  release (): Promise<void>
  /** Destroy the remote queue and await the correlated acknowledgement. */
  destroy (options?: QueueOptions): Promise<void>
  on (event: QueueLifecycleEvent, listener: (handle: this) => void): this
  once (event: QueueLifecycleEvent, listener: (handle: this) => void): this
  off (event: QueueLifecycleEvent, listener: (handle: this) => void): this
}

/** A JSON double-ended queue with the same lifecycle as a NamedQueue. */
export interface NamedDeque<V> extends NamedQueue<V> {
  readonly type: QueueType.Deque
  /** Prepend a non-null JSON value. A transport failure leaves the outcome unknown. */
  offerHead (value: V, options?: QueueOptions): Promise<QueueOfferResult>
  /** Return the last value without removing it, or null when empty. */
  peekTail (options?: QueueOptions): Promise<V | null>
  /** Remove and return the last value, or null when empty. */
  pollTail (options?: QueueOptions): Promise<V | null>
}

class QueueClient<V, T extends QueueType = QueueType> extends EventEmitter implements NamedQueue<V> {
  private state: 'active' | 'destroying' | 'destroyed' | 'released' = 'active'
  private readonly codec = util.SerializerRegistry.instance().serializer('json')
  private readonly nullValue = this.codec.serialize(null)

  constructor (readonly name: string, readonly type: T, readonly id: number,
               private readonly stream: QueueStream) {
    super()
  }

  get active (): boolean { return this.state === 'active' && !this.stream.closed }
  get released (): boolean { return this.state === 'released' }
  get destroyed (): boolean { return this.state === 'destroyed' }

  private check (): void {
    if (!this.active) throw new Error('Queue is no longer active: ' + this.name)
  }

  private async call (operation: string, options?: QueueOptions, payload?: Payload) {
    this.check()
    return this.stream.call(operation, this.id, payload, options)
  }

  offerTail (value: V, options?: QueueOptions): Promise<QueueOfferResult> {
    return this.offer('OfferTail', value, options)
  }

  protected async offer (operation: 'OfferHead' | 'OfferTail', value: V, options?: QueueOptions): Promise<QueueOfferResult> {
    this.check()
    options?.signal?.throwIfAborted()
    if (value == null) throw new TypeError('Queues cannot contain null or undefined')
    const bytes = this.codec.serialize(value)
    // JSON.stringify also emits null for non-finite numbers and some toJSON implementations.
    if (bytes.equals(this.nullValue)) throw new TypeError('Queues cannot contain JSON null')
    const reply = await this.call(operation, options, pack(google + 'BytesValue', { value: bytes }))
    const result = unpack<{ succeeded: boolean, index: string }>(queue + 'QueueOfferResult', reply?.message)
    if (result.succeeded) return { succeeded: true, index: BigInt(result.index) }
    // Both append and prepend return Long.MIN_VALUE when capacity prevents insertion.
    return { succeeded: false, reason: result.index === '-9223372036854775808' ? 'capacity' : 'rejected' }
  }

  protected async read (operation: 'PeekHead' | 'PeekTail' | 'PollHead' | 'PollTail', options?: QueueOptions): Promise<V | null> {
    const reply = await this.call(operation, options)
    const result = unpack<{ present: boolean, value: Buffer }>('coherence.common.v1.OptionalValue', reply?.message)
    if (!result.present) return null
    const value = this.codec.deserialize(result.value)
    if (value == null) throw new Error('Invalid null queue element')
    return value
  }

  peekHead (options?: QueueOptions): Promise<V | null> { return this.read('PeekHead', options) }
  pollHead (options?: QueueOptions): Promise<V | null> { return this.read('PollHead', options) }

  async size (options?: QueueOptions): Promise<number> {
    return unpack<{ value: number }>(google + 'Int32Value', (await this.call('Size', options))?.message).value
  }

  async isReady (options?: QueueOptions): Promise<boolean> {
    return unpack<{ value: boolean }>(google + 'BoolValue', (await this.call('IsReady', options))?.message).value
  }

  async isEmpty (options?: QueueOptions): Promise<boolean> {
    return unpack<{ value: boolean }>(google + 'BoolValue', (await this.call('IsEmpty', options))?.message).value
  }

  async clear (options?: QueueOptions): Promise<void> {
    if (await this.call('Clear', options)) throw new Error('Unexpected Clear response')
  }

  async release (): Promise<void> {
    if (this.active) this.retire('released')
  }

  async destroy (options?: QueueOptions): Promise<void> {
    this.check()
    options?.signal?.throwIfAborted()
    if (options?.deadline != null && !(+options.deadline > Date.now())) throw timeout('Destroy')
    this.state = 'destroying'
    try {
      if (await this.stream.call('Destroy', this.id, undefined, options)) throw new Error('Unexpected Destroy response')
      this.retire('destroyed')
    } catch (error) {
      // A Destroyed event can precede either terminal. Never resurrect a retired handle.
      if (!this.destroyed && !this.released) {
        if (error instanceof RequestError) this.state = 'active'
        else {
          this.stream.detached = true
          this.retire('released')
        }
      }
      throw error
    }
  }

  retire (state: 'released' | 'destroyed'): void {
    if (this.released || this.destroyed) return
    this.state = state
    this.stream.remove(this)
    notify(this, state, this)
    this.removeAllListeners()
  }
}

class DequeClient<V> extends QueueClient<V, QueueType.Deque> implements NamedDeque<V> {
  offerHead (value: V, options?: QueueOptions): Promise<QueueOfferResult> {
    return this.offer('OfferHead', value, options)
  }

  peekTail (options?: QueueOptions): Promise<V | null> { return this.read('PeekTail', options) }
  pollTail (options?: QueueOptions): Promise<V | null> { return this.read('PollTail', options) }
}

/** IDs and name bindings are local to one QueueService subChannel. */
class QueueStream extends Service {
  private readonly handles = new Map<number, QueueClient<unknown>>()
  private readonly kinds = new Map<string, QueueType>()
  private readonly retired = new Set<number>()
  private calls = 0
  private opening = 0
  detached = false

  constructor (session: Session, readonly namespace: string, private readonly owner: Queues) {
    super(session, 'QueueService', namespace, 'json')
  }

  async ensure (name: string, type: QueueType, signal: AbortSignal): Promise<QueueClient<unknown>> {
    const previous = this.kinds.get(name)
    if (previous && previous !== type) throw new Error('Conflicting queue type for ' + name)
    this.opening++
    try {
      const payload = pack(queue + 'EnsureQueueRequest', { queue: name, type })
      const reply = await this.request('EnsureQueue', undefined, payload, { signal, deadline: Infinity })
      signal.throwIfAborted()
      if (this.closed || !reply || reply.target <= 0 || this.retired.has(reply.target) || this.handles.has(reply.target)) {
        this.detached = true
        throw new Error('Invalid or retired proxy ID for ' + name)
      }
      const handle = type === QueueType.Deque
        ? new DequeClient(name, type, reply.target, this)
        : new QueueClient(name, type, reply.target, this)
      this.kinds.set(name, type)
      this.handles.set(reply.target, handle)
      this.owner.handles.set(queueKey(this.namespace, name), handle)
      return handle
    } finally {
      this.opening--
      if (!this.opening) this.retired.clear()
      this.drain()
    }
  }

  async call (type: string, id: number, message?: Payload, options?: QueueOptions) {
    this.calls++
    try {
      return await this.request(type, id, message, options)
    } finally {
      this.calls--
      this.drain()
    }
  }

  protected dispatch (event: Reply): void {
    const handle = this.handles.get(event.target)
    if (event.type === 'Destroyed') {
      // A peer destroy can leave a stale name -> ID mapping even after local release.
      // Keep this stream for siblings and outstanding replies only. Never echo Destroy.
      this.detached = true
      if (this.opening) this.retired.add(event.target)
      handle?.retire('destroyed')
      this.drain()
    } else if (handle && event.type === 'Truncated') {
      notify(handle, 'truncated', handle)
    }
  }

  remove (handle: QueueClient<unknown>): void {
    this.handles.delete(handle.id)
    const key = queueKey(this.namespace, handle.name)
    if (this.owner.handles.get(key) === handle) this.owner.handles.delete(key)
    if (handle.destroyed) this.detached = true
    this.withdraw(handle.id)
    this.drain()
  }

  private drain (): void {
    if (!this.handles.size && !this.opening && !this.calls) this.close()
  }

  close (error?: Error): void {
    if (this.closed) return
    super.close(error)
    this.owner.streams.delete(this)
    for (const handle of this.handles.values()) handle.retire('released')
  }
}

interface Opening {
  type: QueueType
  stream: QueueStream
  controller: AbortController
  waiters: Set<PromiseWithResolvers<QueueClient<unknown>>>
}

/** @internal One registry per session, including streams draining after a peer destroy. */
export class Queues {
  readonly handles = new Map<string, QueueClient<unknown>>()
  readonly streams = new Set<QueueStream>()
  private readonly opening = new Map<string, Opening>()

  constructor (private readonly session: Session) {}

  async get<V> (name: string, type: QueueType, options: QueueOptions): Promise<NamedQueue<V>> {
    if (this.session.options.format !== 'json') throw new Error('Queues require a JSON session')
    if (typeof name !== 'string' || !name.trim()) throw new TypeError('A queue name is required')
    if (type !== QueueType.FIFO && type !== QueueType.Paged && type !== QueueType.Deque) {
      throw new TypeError('Unsupported queue type')
    }
    const { signal } = options
    signal?.throwIfAborted()
    const deadline = Number(options.deadline ?? this.session.callOptions().deadline ?? Infinity)
    if (!(deadline > Date.now())) throw timeout('EnsureQueue')
    const scope = this.session.scope
    const key = queueKey(scope, name)
    const handle = this.handles.get(key)
    let opening = this.opening.get(key)
    const existing = handle ?? opening
    if (existing && existing.type !== type) throw new Error('Conflicting queue type for ' + name)
    if (handle) {
      if (!handle.active) throw new Error('Queue is no longer active: ' + name)
      return handle as NamedQueue<V>
    }
    if (!opening) {
      if (this.opening.size >= MAX_PENDING) throw new Error('Too many pending queue acquisitions')
      let stream = Array.from(this.streams).find(s => !s.detached && s.namespace === scope)
      if (!stream) {
        stream = new QueueStream(this.session, scope, this)
        this.streams.add(stream)
      }
      opening = { type, stream, controller: new AbortController(), waiters: new Set() }
      this.opening.set(key, opening)
      void this.ensure(key, name, opening)
    }
    return this.wait(key, opening, deadline, signal) as Promise<NamedQueue<V>>
  }

  private async ensure (key: string, name: string, opening: Opening): Promise<void> {
    try {
      const handle = await opening.stream.ensure(name, opening.type, opening.controller.signal)
      for (const waiter of opening.waiters) waiter.resolve(handle)
    } catch (error) {
      for (const waiter of opening.waiters) waiter.reject(error)
    } finally {
      if (this.opening.get(key) === opening) this.opening.delete(key)
      opening.waiters.clear()
    }
  }

  // Acquirers share one Ensure. Withdraw it synchronously when the last waiter leaves,
  // even if the stream becomes writable before the next promise continuation.
  private async wait (key: string, opening: Opening, deadline: number, signal?: AbortSignal) {
    if (opening.waiters.size >= MAX_PENDING) throw new Error('Too many pending queue acquisitions')
    const waiter = Promise.withResolvers<QueueClient<unknown>>()
    opening.waiters.add(waiter)
    const cancel = (error: unknown) => {
      if (!opening.waiters.delete(waiter)) return
      if (!opening.waiters.size) {
        this.opening.delete(key)
        // The proxy might already have assigned a kind to this name.
        opening.stream.detached = true
        opening.controller.abort()
      }
      waiter.reject(error)
    }
    const stop = alarm(deadline, () => cancel(timeout('EnsureQueue')))
    const abort = signal && addAbortListener(signal, () => cancel(signal.reason))
    try {
      return await waiter.promise
    } finally {
      stop()
      abort?.[Symbol.dispose]()
    }
  }

  close (): void {
    for (const stream of this.streams) stream.close()
  }
}
