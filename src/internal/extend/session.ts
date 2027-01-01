/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { once } from 'node:events'
import { Socket } from 'node:net'
import { serializeKey } from '../../key-identity'
import { PofContext } from '../../pof-context'
import { PofFrame } from '../../pof-frame'
import * as protocol from './protocol'

export interface Cache {
  /** Absence is undefined. A stored null is a complete POF frame. */
  lookup (key: unknown, signal?: AbortSignal): Promise<PofFrame | undefined>
  put (key: unknown, value: PofFrame, signal?: AbortSignal): Promise<void>
  remove (key: unknown, signal?: AbortSignal): Promise<void>
  release (signal?: AbortSignal): Promise<void>
}

export class UncertainMutation extends Error {
  constructor (cause: unknown) {
    super('Extend mutation outcome is unknown', { cause })
  }
}

function deadline (signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(10000)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/** One request at a time across all channels, including open and release.
 * A protocol violation or an interrupted exchange retires this connection. */
export class ExtendSession {
  private next = BigInt(0)
  private service = 0
  private readonly caches = new Map<string, { id: number, handle: Cache }>()
  private readonly socket = new Socket()
  private readonly closed = new AbortController()
  private readonly queue = new Set<() => void>()
  private busy = false
  private receive?: (data: Buffer) => void

  private constructor (private readonly codec: PofContext) {
    this.socket.on('error', err => this.stop(err))
    this.socket.on('close', () => this.close())
    this.socket.on('data', (data: Buffer) => {
      if (!this.receive) this.stop(new Error('Unexpected Extend message'))
      else this.receive(data)
    })
  }

  static async open (port: number, codec = new PofContext(), signal?: AbortSignal): Promise<ExtendSession> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('Invalid loopback port')
    const limit = deadline(signal)
    limit.throwIfAborted()
    const s = new ExtendSession(codec)
    try {
      s.socket.connect(port, '127.0.0.1')
      await once(s.socket, 'connect', { signal: limit })
      await s.exchange(protocol.openConnection(++s.next), limit)
      s.service = await s.exchange(protocol.openService(++s.next), limit)
      return s
    } catch (err) {
      s.close()
      throw err
    }
  }

  close (): void {
    this.stop(new Error('Extend session closed'))
  }

  private stop (cause: unknown): void {
    if (this.closed.signal.aborted) return
    this.closed.abort(cause)
    this.caches.clear()
    this.socket.destroy()
  }

  private async run<T> (signal: AbortSignal | undefined, operation: (limit: AbortSignal) => Promise<T>): Promise<T> {
    const limit = AbortSignal.any([deadline(signal), this.closed.signal])
    limit.throwIfAborted()
    if (this.busy) {
      if (this.queue.size >= 16) throw new Error('Extend request queue full')
      const waiter = Promise.withResolvers<void>()
      const cancel = () => {
        this.queue.delete(waiter.resolve)
        waiter.reject(limit.reason)
      }
      this.queue.add(waiter.resolve)
      limit.addEventListener('abort', cancel, { once: true })
      try {
        await waiter.promise
      } finally {
        limit.removeEventListener('abort', cancel)
      }
    }
    this.busy = true
    try {
      limit.throwIfAborted()
      return await operation(limit)
    } finally {
      const next = this.queue.values().next().value
      if (next) {
        this.queue.delete(next)
        next()
      } else this.busy = false
    }
  }

  private async exchange<T> (request: protocol.Request<T> | Buffer, signal: AbortSignal, mutation = false): Promise<T> {
    this.closed.signal.throwIfAborted()
    signal.throwIfAborted()
    const done = Promise.withResolvers<T>()
    const limit = AbortSignal.any([signal, this.closed.signal])
    const cancel = () => done.reject(limit.reason)
    limit.addEventListener('abort', cancel, { once: true })
    let sent = false
    try {
      if (Buffer.isBuffer(request)) {
        // One-way close completes on local write, without a remote acknowledgment.
        this.socket.write(request, err => err ? done.reject(err) : done.resolve(undefined as T))
      } else {
        const reader = new protocol.FrameReader()
        this.receive = bytes => {
          try {
            const body = reader.push(bytes)
            if (body) {
              this.receive = undefined
              done.resolve(request.read(body))
            }
          } catch (err) {
            done.reject(err)
          }
        }
        this.socket.write(request.bytes)
        sent = true
      }
      return await done.promise
    } catch (err) {
      this.stop(err)
      if (mutation && sent) throw new UncertainMutation(err)
      throw err
    } finally {
      this.receive = undefined
      limit.removeEventListener('abort', cancel)
    }
  }

  async ensure (name: string, signal?: AbortSignal): Promise<Cache> {
    if (typeof name !== 'string' || !name.length) throw new TypeError('Expected a cache name')
    return this.run(signal, async limit => {
      const prior = this.caches.get(name)
      if (prior) return prior.handle
      const id = await this.exchange(protocol.ensureCache(this.service, ++this.next, name), limit)
      try {
        if (id === this.service || Array.from(this.caches.values()).some(c => c.id === id)) {
          throw new Error('Duplicate Extend channel')
        }
        await this.exchange(protocol.acceptChannel(++this.next, id), limit)
      } catch (err) {
        this.stop(err)
        throw err
      }
      const handle = this.cache(name, id)
      this.caches.set(name, { id, handle })
      return handle
    })
  }

  private cache (name: string, id: number): Cache {
    const active = () => this.caches.get(name)?.handle === handle
    const check = () => {
      this.closed.signal.throwIfAborted()
      if (!active()) throw new Error('Extend cache released')
    }
    // Bind the actual key before waiting. Check the handle again after any
    // queued release, even if the peer recycled the same numeric channel.
    const call = async <T>(key: unknown, signal: AbortSignal | undefined, mutation: boolean,
                           build: (seq: bigint, key: Buffer) => protocol.Request<T>) => {
      check()
      signal?.throwIfAborted()
      const bytes = serializeKey(this.codec, key)
      return this.run(signal, limit => {
        check()
        return this.exchange(build(++this.next, bytes), limit, mutation)
      })
    }
    const handle: Cache = {
      lookup: (key, signal) => call(key, signal, false, (seq, k) => protocol.lookup(id, seq, k)),
      put: async (key, value, signal) => {
        if (!(value instanceof PofFrame)) throw new TypeError('Expected a POF frame')
        const bytes = value.toBuffer()
        return call(key, signal, true, (seq, k) => protocol.put(id, seq, k, bytes))
      },
      remove: (key, signal) => call(key, signal, true, (seq, k) => protocol.remove(id, seq, k)),
      release: signal => this.run(signal, async limit => {
        if (!active()) return
        await this.exchange(protocol.closeChannel(id), limit)
        this.caches.delete(name)
      })
    }
    return Object.freeze(handle)
  }
}
