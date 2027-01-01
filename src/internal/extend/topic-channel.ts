/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { TopicOptions } from '../../named-topic'
import { PofSerializer, type PofValue } from '../../pof'
import type { Connection } from './connection'
import type { Peer } from './peer'
import { type Fields, lifecycle, prefix, request, requireWire, yes } from './protocol'
import { channels, ensure, enumName, integer, type Kind, type Opened, opened, str } from './topic-wire'

const events = new PofSerializer({ maxDepth: 8, maxElements: 131080 })
const maxPending = 256

export function budget (timeout: number, options: TopicOptions = {}) {
  const { signal, deadline } = options
  signal?.throwIfAborted()
  const ms = deadline === undefined ? timeout : Math.min(timeout, Number(deadline) - Date.now())
  if (!(ms > 0)) throw new DOMException('Topic deadline exceeded', 'TimeoutError')
  const timer = AbortSignal.timeout(Math.ceil(ms))
  return signal ? AbortSignal.any([signal, timer]) : timer
}

/** Waiting cancellation is local. Only an in-flight exchange can retire a peer. */
export class Serial {
  private readonly queue = new Set<() => void>()
  private busy = false

  async run<T> (limit: AbortSignal, action: () => Promise<T>): Promise<T> {
    limit.throwIfAborted()
    if (this.busy) {
      if (this.queue.size >= maxPending) throw new RangeError('Too many pending topic calls')
      const turn = Promise.withResolvers<void>()
      const cancel = () => {
        if (this.queue.delete(turn.resolve)) turn.reject(limit.reason)
      }
      this.queue.add(turn.resolve)
      limit.addEventListener('abort', cancel, { once: true })
      try { await turn.promise } finally { limit.removeEventListener('abort', cancel) }
    }
    this.busy = true
    try {
      limit.throwIfAborted()
      return await action()
    } finally {
      const next = this.queue.values().next().value
      if (next) {
        this.queue.delete(next)
        next()
      } else this.busy = false
    }
  }
}

type Decode<T> = (value: PofValue) => T
export type Send = <T>(op: number, fields: Fields, read: Decode<T>, mutation?: boolean, service?: boolean) => Promise<T>

function subscriberEvent (fields: Map<number, PofValue>, restrict: (owned: Set<number>) => void) {
  requireWire([...fields.keys()].every(i => i === 10 || i === 11 || i === 12))
  const type = fields.has(10) ? integer(fields.get(10)) : 0
  const populated = fields.get(11)
  if (populated) {
    requireWire(populated.type === 'int[]')
    channels(populated.value)
  }
  const assigned = fields.get(12)
  requireWire(!assigned || (assigned.type === 'UniformCollection' && assigned.elementType === 'Integer'))
  const allocation = channels(assigned ? assigned.value.map(integer) : [])
  switch (type) {
    case 1: restrict(allocation); return false
    case 2: case 8:
      // Connector disconnection can leave TCP open and later reassign
      // identical channel numbers. Never restore prior commit authority.
      restrict(new Set())
      return false
    case 3: case 4: return false
    case 0: case 5: case 6: case 7: return true
    default: throw new Error('Unknown Extend subscriber notification')
  }
}

function publisherEvent (fields: Map<number, PofValue>) {
  requireWire([...fields.keys()].every(i => i === 10 || i === 20))
  const freed = fields.get(20)
  if (freed) {
    requireWire(freed.type === 'int[]')
    channels(freed.value)
  }
  switch (enumName(fields.get(10), 547)) {
    case 'Connected': case 'ChannelsFreed': return false
    case 'Destroyed': case 'Released': case 'Disconnected': return true
    default: throw new Error('Unknown Extend publisher notification')
  }
}

/** One topic, publisher or simple subscriber on its own negotiated peer. */
export class TopicChannel {
  private readonly queue = new Serial()
  private peer!: Peer
  private service!: number
  private destroying = false
  info!: Opened
  onDestroyed?: () => void
  onAssignment?: (owned: Set<number>) => void

  private constructor (readonly name: string, readonly kind: Kind, readonly timeout: number) {}

  static async open (connection: Connection, timeout: number, name: string, kind: Kind, limit: AbortSignal, group?: string) {
    const channel = new TopicChannel(name, kind, timeout)
    const fields: Fields = [[1, str(name)]]
    if (kind === 'subscriber') {
      // A blocking receive waits locally only after a confirmed empty reply.
      fields.push([12, yes])
      if (group !== undefined) fields.push([13, str(group)])
    }
    const result = await connection.topic(
      (ch, seq) => request(ch, 1, ensure[kind], seq, fields, value => opened(value, kind, group)),
      (id, body) => channel.notice(id, body), limit)
    channel.info = result.info
    channel.peer = result.peer
    channel.service = result.service
    channel.closed.throwIfAborted()
    return channel
  }

  get closed () { return this.peer.stopped }
  close () { this.peer.stop() }

  private notice (id: number, body: Buffer) {
    const channel = prefix(body)
    requireWire(!!channel)
    if (body[channel[1]] === 0) return false
    let terminal = true
    if (!channel[0]) {
      const close = lifecycle(body)
      requireWire(close?.kind === 'closed' && close.id === id)
    } else {
      requireWire(channel[0] === id)
      const message = events.deserializeRaw(body.subarray(channel[1]))
      requireWire(message.type === 'UserType' && message.version === 1)
      terminal = this.event(message.typeId, new Map(message.fields))
    }
    // DestroyEvent and NotifyChannelClosed do not settle DestroyTopic.
    if (terminal && !this.destroying) throw new Error('Extend topic channel retired')
    return true
  }

  private event (type: number, fields: Map<number, PofValue>) {
    if (this.kind === 'subscriber' && type === 25) return subscriberEvent(fields, owned => this.onAssignment?.(owned))
    if (this.kind === 'publisher' && type === 6) return publisherEvent(fields)
    requireWire(this.kind === 'topic' && type === 4 && [...fields.keys()].every(i => i === 0 || i === 1))
    const source = fields.get(0)
    const topic = fields.get(1)
    requireWire(source?.type === 'null' || source?.type === 'String')
    requireWire(!topic || (topic.type === 'String' && topic.value === this.name))
    this.onDestroyed?.()
    return true
  }

  run<T> (signal: AbortSignal, action: (send: Send) => Promise<T>) {
    const limit = AbortSignal.any([signal, this.closed])
    return this.queue.run(limit, () => {
      const send: Send = (op, fields, read, mutation = false, service = false) => {
        const id = service ? this.service : this.info.id
        if (service) fields = [[1, str(this.name)], ...fields]
        if (service && op === 3) this.destroying = true
        return this.peer.call(id, (ch, seq) => request(ch, 1, op, seq, fields, read), limit, mutation)
      }
      return action(send)
    })
  }
}
