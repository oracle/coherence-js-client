/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { EventEmitter } from 'node:events'
import { notify } from '../../events'
import type { NamedTopic, TopicOptions, TopicLifecycleEvent, PublishOptions } from '../../named-topic'
import type { SubscriberOptions } from '../../topic-subscriber'
import { MessageCodec } from '../../v1/message-codec'
import type { PofContext } from '../../pof-context'
import type { Connection } from './connection'
import { requireWire } from './protocol'
import { budget, Serial } from './serial'
import { TopicChannel } from './topic-channel'
import { checkChannel, NativePublisher, NativeSubscriber } from './topic-clients'
import { empty, groups, integer, str } from './topic-wire'

function checkName (value: string) {
  if (typeof value !== 'string' || !value.trim() || /[\ud800-\udfff]/u.test(value)) {
    throw new TypeError('Expected a nonempty topic or group name')
  }
}

class NativeTopic<V> extends EventEmitter implements NamedTopic<V> {
  private state: 'active' | 'destroying' | TopicLifecycleEvent = 'active'
  private readonly children = new Map<TopicChannel, string | undefined>()
  private readonly pending = new Map<AbortController, string | undefined>()
  private readonly deleting = new Set<string>()

  constructor (readonly name: string, private readonly link: TopicChannel, private readonly connection: Connection,
               private readonly codec: MessageCodec, private readonly remove: () => void) {
    super()
    link.onDestroyed = () => this.retire('destroyed')
    link.closed.addEventListener('abort', () => this.retire('released'), { once: true })
  }

  get active () { return this.state === 'active' }
  get released () { return this.state === 'released' }
  get destroyed () { return this.state === 'destroyed' }

  private check (group?: string) {
    if (!this.active) throw new Error('Topic is no longer active')
    if (group !== undefined) {
      checkName(group)
      if (this.deleting.has(group)) throw new Error('Subscriber group deletion in progress')
    }
  }

  private retire (state: TopicLifecycleEvent) {
    if (this.released || this.destroyed) return
    this.state = state
    this.remove()
    this.stopChildren()
    notify(this, state, this)
  }

  private stopChildren (group?: string) {
    for (const [opening, owner] of this.pending) if (group === undefined || owner === group) opening.abort()
    for (const [child, owner] of this.children) if (group === undefined || owner === group) child.close()
  }

  async release () {
    if (this.active) this.link.close()
  }

  async destroy (options?: TopicOptions) {
    this.check()
    const limit = budget(this.link.timeout, options)
    this.state = 'destroying'
    try {
      await this.link.run(limit, send => send(3, [], value => {
        requireWire(value.type === 'Boolean' && value.value)
      }, true, true))
      this.retire('destroyed')
    } finally {
      this.link.close()
    }
  }

  async ensureSubscriberGroup (group: string, options?: TopicOptions) {
    checkName(group)
    this.check(group)
    await this.link.run(budget(this.link.timeout, options), send => send(2, [[10, str(group)]], empty, true))
  }

  async getSubscriberGroups (options?: TopicOptions) {
    this.check()
    return this.link.run(budget(this.link.timeout, options), send => send(6, [], groups, false, true))
  }

  async getRemainingMessages (group: string, options?: TopicOptions) {
    checkName(group)
    this.check(group)
    return this.link.run(budget(this.link.timeout, options), send => send(1, [[10, str(group)]], value => {
      const n = integer(value)
      requireWire(n >= 0)
      return n
    }))
  }

  async destroySubscriberGroup (group: string, options?: TopicOptions) {
    checkName(group)
    this.check(group)
    this.deleting.add(group)
    try {
      await this.link.run(budget(this.link.timeout, options), send => send(3, [[10, str(group)]], empty, true))
      this.stopChildren(group)
    } finally {
      this.deleting.delete(group)
    }
  }

  async createPublisher (options: PublishOptions = {}) {
    const { channel = 0 } = options
    checkChannel(channel)
    return this.open('publisher', options, link => new NativePublisher<V>(link, this.codec, channel))
  }

  async createSubscriber (options: SubscriberOptions = {}) {
    const { group, completeOnEmpty = false } = options
    if (typeof completeOnEmpty !== 'boolean') throw new TypeError('Expected boolean completeOnEmpty')
    return this.open('subscriber', options,
      link => new NativeSubscriber<V>(link, this.codec, group, completeOnEmpty), group)
  }

  private async open<T> (kind: 'publisher' | 'subscriber', options: TopicOptions,
                         bind: (link: TopicChannel) => T, group?: string) {
    this.check(group)
    if (this.pending.size >= 256) throw new Error('Too many pending topic children')
    const opening = new AbortController()
    const limit = AbortSignal.any([opening.signal, budget(this.link.timeout, options)])
    this.pending.set(opening, group)
    let child: TopicChannel | undefined
    try {
      const link = await TopicChannel.open(this.connection, this.link.timeout, this.name, kind, limit, group)
      child = link
      limit.throwIfAborted()
      link.closed.throwIfAborted()
      this.check(group)
      const result = bind(link)
      this.children.set(link, group)
      link.closed.addEventListener('abort', () => this.children.delete(link), { once: true })
      return result
    } catch (error) {
      child?.close()
      throw error
    } finally {
      this.pending.delete(opening)
    }
  }
}

const versions = Object.freeze({ messaging: 3, topicService: 1, namedTopic: 1 })

/** Only explicit acquisition negotiates a topic. A later acquisition may
 * open a new generation. Publishers, subscribers and receipts never migrate. */
export class NativeTopics {
  private readonly handles = new Map<string, NativeTopic<unknown>>()
  private readonly opens = new Serial()

  private readonly codec: MessageCodec

  constructor (private readonly connection: Connection, codec: PofContext, private readonly timeout: number) {
    this.codec = new MessageCodec(codec)
  }

  get negotiated () { return this.handles.size ? versions : undefined }

  async get<V> (name: string, options?: TopicOptions): Promise<NamedTopic<V>> {
    checkName(name)
    const limit = AbortSignal.any([budget(this.timeout, options), this.connection.stopped])
    return this.opens.run(limit, async () => {
      const current = this.handles.get(name)
      if (current) {
        if (!current.active) throw new Error('Topic destruction in progress')
        return current as NamedTopic<V>
      }
      const link = await TopicChannel.open(this.connection, this.timeout, name, 'topic', limit)
      link.closed.throwIfAborted()
      if (limit.aborted) {
        link.close()
        throw limit.reason
      }
      const handle = new NativeTopic<V>(name, link, this.connection, this.codec, () => {
        if (this.handles.get(name) === handle) this.handles.delete(name)
      })
      this.handles.set(name, handle)
      return handle
    })
  }

  close () {
    for (const topic of this.handles.values()) void topic.release()
  }
}
