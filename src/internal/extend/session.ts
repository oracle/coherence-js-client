/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { EventEmitter } from 'node:events'
import { event, notify } from '../../events'
import type { NamedCache } from '../../named-cache-client'
import { type QueueOptions, QueueType } from '../../named-queue'
import type { NamedTopic, TopicOptions } from '../../named-topic'
import { PofContext } from '../../pof-context'
import { extendOperations, ExtendSessionOptions, TransportCapabilities, TransportOperation, UnsupportedOperationError } from '../../transport'
import { createCache, Handle, ExtendCache } from './cache'
import { declarations, NativeQueues, type ExtendQueue, type ExtendDeque } from './queues'
import { NativeTopics } from './topics'
import { Connection } from './connection'
import { plainOptions, route } from './route'

const allowed = ['transport', 'address', 'format', 'plaintext', 'pofTypes', 'requestTimeoutInMillis', 'signal',
  'proxy', 'scope', 'subport', 'tls', 'identityToken', 'reconnect', 'keyAssociation', 'verifiedQueues']

function validate (options: ExtendSessionOptions) {
  plainOptions(options, allowed)
  const { transport, address, format, pofTypes, signal, requestTimeoutInMillis = 10000 } = options
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('Expected an AbortSignal')
  if (transport !== 'extend' || format !== 'pof') throw new TypeError('Extend requires format: pof')
  if (!Number.isInteger(requestTimeoutInMillis) || requestTimeoutInMillis < 1 || requestTimeoutInMillis > 10000) {
    throw new RangeError('Extend requestTimeoutInMillis must be between 1 and 10000')
  }
  const target = route(options)
  const codec = new PofContext(pofTypes)
  const config = Object.freeze({ transport, address, format, plaintext: !target.tls, pofTypes: codec.types,
    requestTimeoutInMillis, reconnect: target.reconnect, scope: options.scope ?? '', proxy: target.service,
    serverName: target.tls?.serverName, subport: options.subport, verifiedQueues: declarations(options.verifiedQueues) })
  return { config, codec, target, signal }
}

/** Experimental native Extend connection. Use Session.connect. */
export class ExtendSession extends EventEmitter {
  private readonly queues: NativeQueues
  private readonly operations: readonly TransportOperation[]
  private readonly topics: NativeTopics
  private readonly handles = new Map<string, Handle<unknown, unknown>>()

  private constructor (readonly options: ReturnType<typeof validate>['config'],
                       private readonly codec: PofContext, private readonly connection: Connection) {
    super()
    this.queues = new NativeQueues(connection, codec, options.requestTimeoutInMillis, options.verifiedQueues)
    const operations = [...extendOperations]
    if (options.verifiedQueues.length) operations.push('getQueue')
    if (options.verifiedQueues.some(q => q.type === QueueType.Deque)) operations.push('getDeque')
    this.operations = Object.freeze(operations)
    this.topics = new NativeTopics(connection, codec, options.requestTimeoutInMillis)
  }

  /** @internal */
  static async open (options: ExtendSessionOptions): Promise<ExtendSession> {
    const { config, codec, target, signal } = validate(options)
    const connection = await Connection.establish(target, codec, signal, config.requestTimeoutInMillis)
    connection.stopped.throwIfAborted()
    const session = new ExtendSession(config, codec, connection)
    connection.onConnectivity = connected => {
      if (!connected) {
        // RESET callbacks can reenter another cache on this connection.
        // Withdraw all affected fronts and views before invoking any owner.
        const resets: Array<() => void> = []
        for (const handle of session.handles.values()) handle.gap(resets)
        for (const reset of resets) reset()
      }
      notify(session, connected ? event.SessionLifecycleEvent.RECONNECTED : event.SessionLifecycleEvent.DISCONNECTED)
    }
    connection.stopped.addEventListener('abort', () => {
      session.queues.close()
      session.topics.close()
      for (const handle of session.handles.values()) handle.retire()
    }, { once: true })
    void connection.whenClosed.then(() => notify(session, event.SessionLifecycleEvent.CLOSED))
    return session
  }

  get transport (): 'extend' { return 'extend' }
  get address (): string { return this.options.address }
  get scope (): string { return this.options.scope }
  get closed (): boolean { return this.connection.stopped.aborted }
  get activeCacheCount (): number { return this.handles.size }
  get activeCacheNames (): Set<string> { return new Set(this.handles.keys()) }
  get activeCaches (): NamedCache<unknown, unknown>[] { return Array.from(this.handles.values(), h => h.cache) }

  get capabilities (): TransportCapabilities {
    return Object.freeze({
      transport: this.transport,
      operations: this.closed ? Object.freeze([]) : this.operations,
      ...this.connection.profile,
      negotiatedTopics: this.topics.negotiated,
      deployment: 'unknown'
    })
  }

  getCache<K, V> (name: string, format: string = 'pof'): ExtendCache<K, V> {
    if (this.closed) throw new Error('Session has been closed')
    if (format !== 'pof') throw new UnsupportedOperationError('getCache format')
    if (typeof name !== 'string' || !name.trim() || /[\ud800-\udfff]/u.test(name)) throw new TypeError('Invalid cache name')
    if (this.queues.has(name)) throw new UnsupportedOperationError('cache access to a reserved queue')
    let handle = this.handles.get(name)
    if (!handle) {
      handle = createCache(name, this.connection.channel(name), this.codec, type => {
        if (this.handles.get(name) !== handle) return
        if (type !== event.MapLifecycleEvent.TRUNCATED) this.handles.delete(name)
        notify(this, type, name, 'pof')
      })
      this.handles.set(name, handle)
    }
    return handle.cache as ExtendCache<K, V>
  }

  getMap<K, V> (name: string, format?: string): ExtendCache<K, V> {
    return this.getCache<K, V>(name, format)
  }

  getTopic<V> (name: string, options?: TopicOptions): Promise<NamedTopic<V>> {
    return this.topics.get(name, options)
  }

  getQueue<V> (name: string, type: QueueType.Deque, options?: QueueOptions): Promise<ExtendDeque<V>>
  getQueue<V> (name: string, type?: QueueType, options?: QueueOptions): Promise<ExtendQueue<V>>
  getQueue<V> (name: string, type = QueueType.FIFO, options?: QueueOptions): Promise<ExtendQueue<V>> {
    return this.queues.get<V>(name, type, options)
  }

  getDeque<V> (name: string, options?: QueueOptions): Promise<ExtendDeque<V>> {
    return this.getQueue<V>(name, QueueType.Deque, options)
  }

  async close (): Promise<void> {
    this.connection.close()
    await this.waitUntilClosed()
  }

  async waitUntilClosed (): Promise<boolean> {
    await this.connection.whenClosed
    return true
  }
}
