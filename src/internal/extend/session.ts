/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { EventEmitter } from 'node:events'
import { event, notify } from '../../events'
import type { NamedCache, NamedMap } from '../../named-cache-client'
import type { NamedQueue, NamedDeque, QueueOptions, QueueType } from '../../named-queue'
import type { NamedTopic, TopicOptions } from '../../named-topic'
import { PofContext } from '../../pof-context'
import { basicOperations, ExtendSessionOptions, TransportCapabilities, UnsupportedOperationError } from '../../transport'
import { createCache, Handle } from './cache'
import { Connection } from './connection'
import { versions } from './protocol'

const allowed = new Set(['transport', 'address', 'format', 'plaintext', 'pofTypes', 'requestTimeoutInMillis', 'signal'])

function validate (options: ExtendSessionOptions) {
  const prototype = Object.getPrototypeOf(options)
  if (prototype !== null && prototype !== Object.prototype) throw new TypeError('Expected plain Extend options')
  for (const key of Reflect.ownKeys(options)) {
    const field = Object.getOwnPropertyDescriptor(options, key)
    if (typeof key !== 'string' || !allowed.has(key) || !field || !('value' in field)) {
      throw new TypeError('Invalid Extend option: ' + String(key))
    }
  }
  const { transport, address, format, plaintext, pofTypes, signal, requestTimeoutInMillis = 10000 } = options
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('Expected an AbortSignal')
  if (transport !== 'extend' || plaintext !== true || format !== 'pof') {
    throw new TypeError('Extend requires explicit plaintext: true and format: pof')
  }
  const match = typeof address === 'string' && /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(address)
  if (!match || Number(match[1]) > 65535) throw new TypeError('Expected 127.0.0.1:<port> for Extend')
  if (!Number.isInteger(requestTimeoutInMillis) || requestTimeoutInMillis < 1 || requestTimeoutInMillis > 10000) {
    throw new RangeError('Extend requestTimeoutInMillis must be between 1 and 10000')
  }
  const codec = new PofContext(pofTypes)
  const config = Object.freeze({ transport, address, format, plaintext, pofTypes: codec.types, requestTimeoutInMillis })
  return { config, codec, port: Number(match[1]), signal }
}

/** Experimental, dedicated loopback Extend connection. Use Session.connect. */
export class ExtendSession extends EventEmitter {
  private readonly handles = new Map<string, Handle<unknown, unknown>>()

  private constructor (readonly options: Readonly<Omit<ExtendSessionOptions, 'signal'>>,
                       private readonly codec: PofContext, private readonly connection: Connection) {
    super()
  }

  /** @internal */
  static async open (options: ExtendSessionOptions): Promise<ExtendSession> {
    const { config, codec, port, signal } = validate(options)
    const connection = await Connection.open(port, codec, signal, config.requestTimeoutInMillis)
    connection.stopped.throwIfAborted()
    const session = new ExtendSession(config, codec, connection)
    connection.stopped.addEventListener('abort', () => {
      for (const handle of session.handles.values()) handle.retire()
    }, { once: true })
    void connection.whenClosed.then(() => notify(session, event.SessionLifecycleEvent.CLOSED))
    return session
  }

  get transport (): 'extend' { return 'extend' }
  get address (): string { return this.options.address }
  get scope (): string { return '' }
  get closed (): boolean { return this.connection.stopped.aborted }
  get activeCacheCount (): number { return this.handles.size }
  get activeCacheNames (): Set<string> { return new Set(this.handles.keys()) }
  get activeCaches (): NamedCache<unknown, unknown>[] { return Array.from(this.handles.values(), h => h.cache) }

  get capabilities (): TransportCapabilities {
    return Object.freeze({
      transport: this.transport,
      operations: this.closed ? Object.freeze([]) : basicOperations,
      negotiated: this.closed ? undefined : versions,
      deployment: 'unknown'
    })
  }

  getCache<K, V> (name: string, format: string = 'pof'): NamedCache<K, V> {
    if (this.closed) throw new Error('Session has been closed')
    if (format !== 'pof') throw new UnsupportedOperationError('getCache format')
    if (typeof name !== 'string' || !name.trim() || /[\ud800-\udfff]/u.test(name)) throw new TypeError('Invalid cache name')
    let handle = this.handles.get(name)
    if (!handle) {
      handle = createCache(name, this.connection.channel(name), this.codec, () => {
        if (this.handles.get(name) !== handle) return
        this.handles.delete(name)
        notify(this, event.MapLifecycleEvent.RELEASED, name, 'pof')
      })
      this.handles.set(name, handle)
    }
    return handle.cache as NamedCache<K, V>
  }

  getMap<K, V> (name: string, format?: string): NamedMap<K, V> {
    return this.getCache<K, V>(name, format)
  }

  getTopic<V> (_name: string, _options?: TopicOptions): Promise<NamedTopic<V>> {
    return Promise.reject(new UnsupportedOperationError('getTopic'))
  }

  getQueue<V> (name: string, type: QueueType.Deque, options?: QueueOptions): Promise<NamedDeque<V>>
  getQueue<V> (name: string, type?: QueueType, options?: QueueOptions): Promise<NamedQueue<V>>
  getQueue<V> (_name: string, _type?: QueueType, _options?: QueueOptions): Promise<NamedQueue<V>> {
    return Promise.reject(new UnsupportedOperationError('getQueue'))
  }

  getDeque<V> (_name: string, _options?: QueueOptions): Promise<NamedDeque<V>> {
    return Promise.reject(new UnsupportedOperationError('getDeque'))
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
