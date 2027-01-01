/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { EventEmitter } from 'node:events'
import { notify } from '../../events'
import { QueueType, type NamedQueue, type NamedDeque, type QueueOfferResult,
  type QueueOptions, type QueueLifecycleEvent } from '../../named-queue'
import type { PofContext } from '../../pof-context'
import { UnsupportedOperationError, type VerifiedExtendQueue } from '../../transport'
import { MessageCodec } from '../../v1/message-codec'
import type { Command, Connection } from './connection'
import { clear, expiry, size } from './operations'
import type { Peer } from './peer'
import { maxFrame, Rejected, type Notification } from './protocol'
import { plainOptions } from './route'
import { budget, Serial } from './serial'
import * as wire from './queue-wire'

export interface ExtendQueue<V> extends NamedQueue<V> {
  /** Milliseconds. Zero uses the cache default, -1 requests no expiry. */
  offerTailWithExpiry (value: V, ttl: number, options?: QueueOptions): Promise<QueueOfferResult>
}

export interface ExtendDeque<V> extends NamedDeque<V>, ExtendQueue<V> {
  readonly type: QueueType.Deque
  offerHeadWithExpiry (value: V, ttl: number, options?: QueueOptions): Promise<QueueOfferResult>
}

export function declarations (items: readonly VerifiedExtendQueue[] = []): readonly VerifiedExtendQueue[] {
  if (!Array.isArray(items)) throw new TypeError('Expected a list of verified Extend queues')
  const names = new Set<string>()
  return Object.freeze(Array.from(items, item => {
    plainOptions(item, ['name', 'type', 'expiry'])
    const { name, type, expiry = false } = item
    if (typeof name !== 'string' || !name.trim() || /[\ud800-\udfff]/u.test(name) || names.has(name)) {
      throw new TypeError('Expected a unique nonempty queue name')
    }
    if (type !== QueueType.FIFO && type !== QueueType.Deque) throw new UnsupportedOperationError('queue type')
    if (typeof expiry !== 'boolean') throw new TypeError('Expected boolean queue expiry')
    names.add(name)
    return Object.freeze({ name, type, expiry })
  }))
}

interface Link {
  peer: Peer
  channel: number
  timeout: number
  codec: MessageCodec
  remove: () => void
}

class Queue<V> extends EventEmitter implements ExtendQueue<V> {
  private readonly gate = new Serial()
  private terminal?: QueueLifecycleEvent
  private destroying = false
  private sentDestroy = false
  private buffered = 0

  readonly #spec: VerifiedExtendQueue

  constructor (spec: VerifiedExtendQueue, private readonly link: Link) {
    super()
    this.#spec = spec
    link.peer.stopped.addEventListener('abort', () => this.retire('released'), { once: true })
  }

  get name () { return this.#spec.name }
  get type () { return this.#spec.type }
  get active () { return !this.terminal && !this.destroying }
  get released () { return this.terminal === 'released' }
  get destroyed () { return this.terminal === 'destroyed' }

  check () {
    if (!this.active) throw new Error('Queue is no longer active')
  }

  private retire (event: 'released' | 'destroyed') {
    if (this.terminal) return
    this.terminal = event
    // Reserve the name until an in-flight destroy gets its own terminal.
    if (!this.sentDestroy) this.link.remove()
    notify(this, event, this)
    this.removeAllListeners()
  }

  notice (event: Notification) {
    if (event.kind === 'truncate') {
      if (this.active) notify(this, 'truncated', this)
    } else if (event.kind === 'closed') {
      this.retire('destroyed')
      if (!this.sentDestroy) this.stop()
    } else throw new Error('Unexpected Extend queue notification')
  }

  stop () { this.link.peer.stop() }

  async release () {
    if (this.active) this.stop()
  }

  async destroy (options?: QueueOptions) {
    this.check()
    const { peer, timeout } = this.link
    const signal = AbortSignal.any([budget(timeout, options), peer.stopped])
    this.destroying = true
    try {
      await this.gate.run(signal, async () => {
        // Destroy addresses a cache by name. Never send it from a retired
        // channel, even if an unrelated successor has the same name.
        if (this.terminal) throw new Error('Queue channel retired')
        this.sentDestroy = true
        await peer.destroy(this.#spec.name, signal)
        this.retire('destroyed')
      })
    } finally {
      this.destroying = false
      if (this.sentDestroy) {
        this.stop()
        this.link.remove()
      }
    }
  }

  private async call<R> (command: Command<R>, mutation: boolean, signal: AbortSignal, bytes = 0) {
    this.check()
    if (this.buffered + bytes > maxFrame) throw new RangeError('Queue buffer limit exceeded')
    this.buffered += bytes
    const { peer, channel } = this.link
    const limit = AbortSignal.any([signal, peer.stopped])
    try {
      return await this.gate.run(limit, () => peer.call(channel, command, limit, mutation))
    } finally {
      this.buffered -= bytes
    }
  }

  async size (options?: QueueOptions) {
    return this.call(size, false, budget(this.link.timeout, options))
  }

  async isEmpty (options?: QueueOptions) { return await this.size(options) === 0 }

  async isReady (): Promise<boolean> {
    this.check()
    throw new UnsupportedOperationError('queue.isReady')
  }

  async clear (options?: QueueOptions) {
    await this.call(clear(false), true, budget(this.link.timeout, options))
  }

  protected async offer (prepend: boolean, value: V, ttl: number, options?: QueueOptions) {
    this.check()
    const limit = budget(this.link.timeout, options)
    if (ttl !== 0 && !this.#spec.expiry) throw new UnsupportedOperationError('queue expiry')
    if (typeof ttl !== 'number') throw new TypeError('Expected expiry in milliseconds')
    expiry(ttl)
    const bytes = this.link.codec.encode(value)
    return this.call(wire.offer(this.#spec.name, prepend, bytes, ttl), true, limit, bytes.length)
  }

  protected async read (last: boolean, remove: boolean, options?: QueueOptions) {
    const limit = budget(this.link.timeout, options)
    const value = await this.call(wire.read(this.#spec.name, last, remove), remove, limit)
    return value === null ? null : this.link.codec.decode<V>(value.toBuffer())
  }

  offerTail (value: V, options?: QueueOptions) { return this.offer(false, value, 0, options) }
  offerTailWithExpiry (value: V, ttl: number, options?: QueueOptions) { return this.offer(false, value, ttl, options) }
  peekHead (options?: QueueOptions) { return this.read(false, false, options) }
  pollHead (options?: QueueOptions) { return this.read(false, true, options) }
}

class Deque<V> extends Queue<V> implements ExtendDeque<V> {
  override get type (): QueueType.Deque { return QueueType.Deque }
  offerHead (value: V, options?: QueueOptions) { return this.offer(true, value, 0, options) }
  offerHeadWithExpiry (value: V, ttl: number, options?: QueueOptions) { return this.offer(true, value, ttl, options) }
  peekTail (options?: QueueOptions) { return this.read(true, false, options) }
  pollTail (options?: QueueOptions) { return this.read(true, true, options) }
}

export class NativeQueues {
  private readonly reserved: Map<string, VerifiedExtendQueue>
  private readonly handles = new Map<string, Queue<unknown>>()
  private readonly opens = new Serial()
  private readonly codec: MessageCodec

  constructor (private readonly connection: Connection, codec: PofContext, private readonly timeout: number,
               items: readonly VerifiedExtendQueue[]) {
    this.reserved = new Map(items.map(spec => [spec.name, spec]))
    this.codec = new MessageCodec(codec)
  }

  has (name: string) { return this.reserved.has(name) }

  async get<V> (name: string, type: QueueType, options?: QueueOptions): Promise<ExtendQueue<V>> {
    const spec = this.reserved.get(name)
    if (!spec || spec.type !== type) throw new UnsupportedOperationError('undeclared queue name or type')
    const limit = AbortSignal.any([budget(this.timeout, options), this.connection.stopped])
    return this.opens.run(limit, async () => {
      const current = this.handles.get(name)
      if (current) {
        current.check()
        return current as Queue<V>
      }
      return this.acquire<V>(spec, limit)
    })
  }

  private async acquire<V> (spec: VerifiedExtendQueue, limit: AbortSignal) {
    const { name, type } = spec
    let handle: Queue<V> | undefined
    const { peer, channel } = await this.connection.openQueue(name, limit, event => {
      if (handle) handle.notice(event)
      else if (event.kind !== 'truncate') throw new Error('Queue retired during acquisition')
    })
    try {
      if (!await peer.call(channel, wire.probe(name), limit, false)) {
        throw new UnsupportedOperationError('unverified queue layout')
      }
      // Exercise the storage processor without deserializing user data.
      await peer.call(channel, wire.read(name, false, false), limit, false)
      peer.stopped.throwIfAborted()
      limit.throwIfAborted()
      const link = { peer, channel, timeout: this.timeout, codec: this.codec, remove: () => {
        if (this.handles.get(name) === handle) this.handles.delete(name)
      } }
      handle = type === QueueType.Deque ? new Deque<V>(spec, link) : new Queue<V>(spec, link)
      this.handles.set(name, handle)
      return handle
    } catch (error) {
      peer.stop(error)
      if (error instanceof Rejected) throw new UnsupportedOperationError('queue probe on this proxy')
      throw error
    }
  }

  close () {
    for (const handle of this.handles.values()) handle.stop()
  }
}
