/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { addAbortListener } from 'node:events'
import type { MessageCodec } from './message-codec'
import type { Session } from '../session'
import type { TopicOptions } from '../named-topic'
import { pack, unpack, type Payload, type Reply } from './protocol'
import { topic } from './publication'
import { alarm, Service, timeout } from './transport'

const google = 'google.protobuf.'

export function budget (session: Session, operation: string, options: TopicOptions) {
  const { signal } = options
  signal?.throwIfAborted()
  const deadline = Number(options.deadline ?? session.callOptions().deadline ?? Infinity)
  if (Number.isNaN(deadline) || deadline <= Date.now()) throw timeout(operation)
  return { deadline, signal }
}

export type Budget = ReturnType<typeof budget>

export function watch (operation: string, options: Budget, cancel: (error: unknown) => void) {
  const stop = alarm(options.deadline, () => cancel(timeout(operation)))
  const signal = options.signal
  const abort = signal && addAbortListener(signal, () => cancel(signal.reason))
  return () => {
    stop()
    abort?.[Symbol.dispose]()
  }
}

// A topic and each of its children own independent duplex calls on the session
// channel. Cancelling a child never cancels a sibling or reuses its proxy IDs.
export class TopicStream extends Service {
  private topicId?: number
  publisherProxyId?: number
  onRetire?: () => void
  subscriberGroup?: string
  onSubscriberEvent?: (target: number, type: string) => void

  constructor (session: Session, scope: string, readonly codec: MessageCodec, private readonly destroyed: () => void,
               private readonly retired: () => void) {
    super(session, 'TopicService', scope, codec.format)
  }

  async ensure (name: string, options: TopicOptions): Promise<void> {
    const reply = await this.request('EnsureTopic', undefined, pack(topic + 'EnsureTopicRequest', { topic: name }), options)
    if (!reply?.target || this.closed) throw new Error('Invalid or retired topic proxy')
    this.topicId = reply.target
  }

  async topicRequest (operation: string, payload: Payload, options: TopicOptions) {
    const reply = await this.request(operation, this.topicId, payload, options)
    return reply?.message
  }

  async destroy (kind: 'Topic' | 'Publisher' | 'Subscriber', value: string | number, options: TopicOptions): Promise<void> {
    const payload = pack(google + (kind === 'Topic' ? 'StringValue' : 'Int32Value'), { value })
    const reply = await this.request('Destroy' + kind, undefined, payload, options)
    unpack(google + 'Empty', reply?.message)
  }

  protected dispatch (event: Reply): void {
    const type = event.message?.type_url
    if (type === 'type.googleapis.com/' + topic + 'NamedTopicEvent') {
      if (this.topicId !== undefined && event.target !== this.topicId) return
      if (unpack<{ type: string }>(topic + 'NamedTopicEvent', event.message).type === 'TopicDestroyed') this.destroyed()
    } else if (type === 'type.googleapis.com/' + topic + 'PublisherEvent') {
      this.publisherEvent(event)
    } else if (type === 'type.googleapis.com/' + topic + 'SubscriberEvent') {
      const { type: state } = unpack<{ type: string }>(topic + 'SubscriberEvent', event.message)
      this.onSubscriberEvent?.(event.target, state)
    }
  }

  private publisherEvent (event: Reply): void {
    if (this.publisherProxyId !== undefined && event.target !== this.publisherProxyId) return
    const { type } = unpack<{ type: string }>(topic + 'PublisherEvent', event.message)
    if (type !== 'PublisherDestroyed' && type !== 'PublisherReleased') return
    this.withdraw(event.target)
    if (this.onRetire) this.onRetire()
    else this.close(new Error('Publisher retired while opening'))
  }

  close (error?: Error): void {
    if (this.closed) return
    super.close(error)
    this.retired()
  }
}
