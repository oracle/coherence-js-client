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

export interface CacheChannel {
  /** Absence is undefined. A stored null is a complete POF frame. */
  lookup (key: unknown, signal?: AbortSignal): Promise<PofFrame | undefined>
  put (key: unknown, value: () => PofFrame, signal?: AbortSignal): Promise<PofFrame | null>
  remove (key: unknown, signal?: AbortSignal): Promise<PofFrame | null>
  release (signal?: AbortSignal): Promise<void>
}

export class UncertainMutationError extends Error {
  constructor (cause: unknown) {
    super('Extend mutation outcome is unknown', { cause })
    this.name = 'UncertainMutationError'
  }
}

function deadline (millis: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(millis)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/** One request at a time across all channels, including open and release.
 * A protocol violation or an interrupted exchange retires this connection. */
export class Connection {
  private next = BigInt(0)
  private service = 0
  private readonly channels = new Set<number>()
  private readonly socket = new Socket()
  private readonly closed = new AbortController()
  private readonly ended = Promise.withResolvers<void>()
  private readonly queue = new Set<() => void>()
  private busy = false
  private receive?: (data: Buffer) => void

  private constructor (private readonly codec: PofContext, private readonly timeout: number) {
    this.socket.on('error', err => this.stop(err))
    this.socket.on('close', () => {
      this.close()
      this.ended.resolve()
    })
    this.socket.on('data', (data: Buffer) => {
      if (!this.receive) this.stop(new Error('Unexpected Extend message'))
      else this.receive(data)
    })
  }

  static async open (port: number, codec = new PofContext(), signal?: AbortSignal, timeout = 10000): Promise<Connection> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('Invalid loopback port')
    const limit = deadline(timeout, signal)
    limit.throwIfAborted()
    const s = new Connection(codec, timeout)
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

  get stopped (): AbortSignal { return this.closed.signal }
  get whenClosed (): Promise<void> { return this.ended.promise }

  close (): void {
    this.stop(new Error('Extend session closed'))
  }

  private stop (cause: unknown): void {
    if (this.closed.signal.aborted) return
    this.closed.abort(cause)
    this.channels.clear()
    this.socket.destroy()
  }

  private async run<T> (signal: AbortSignal | undefined, operation: (limit: AbortSignal) => Promise<T>): Promise<T> {
    const limit = AbortSignal.any([deadline(this.timeout, signal), this.closed.signal])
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
      if (mutation && sent) throw new UncertainMutationError(err)
      throw err
    } finally {
      this.receive = undefined
      limit.removeEventListener('abort', cancel)
    }
  }

  private async acquire (name: string, limit: AbortSignal): Promise<number> {
    const id = await this.exchange(protocol.ensureCache(this.service, ++this.next, name), limit)
    try {
      if (id === this.service || this.channels.has(id)) throw new Error('Duplicate Extend channel')
      await this.exchange(protocol.acceptChannel(++this.next, id), limit)
      this.channels.add(id)
      return id
    } catch (err) {
      this.stop(err)
      throw err
    }
  }

  // The session owns one of these per local handle. Ensure and accept are
  // deferred until the first supported operation, inside the same queue slot.
  channel (name: string): CacheChannel {
    let id: number | undefined
    let released = false
    const check = () => {
      this.closed.signal.throwIfAborted()
      if (released) throw new Error('Extend cache released')
    }
    const call = async <T>(key: unknown, signal: AbortSignal | undefined, mutation: boolean,
                           prepare: (bytes: Buffer) => (channel: number, seq: bigint) => protocol.Request<T>) => {
      check()
      signal?.throwIfAborted()
      // Capture the target before running value encoders or waiting for I/O.
      const build = prepare(serializeKey(this.codec, key))
      return this.run(signal, async limit => {
        check()
        id ??= await this.acquire(name, limit)
        return this.exchange(build(id, ++this.next), limit, mutation)
      })
    }
    const handle: CacheChannel = {
      lookup: (key, signal) => call(key, signal, false, k => (ch, seq) => protocol.lookup(ch, seq, k)),
      put: (key, value, signal) => call(key, signal, true, k => {
        const frame = value()
        if (!(frame instanceof PofFrame)) throw new TypeError('Expected a POF frame')
        const bytes = frame.toBuffer()
        return (ch, seq) => protocol.put(ch, seq, k, bytes)
      }),
      remove: (key, signal) => call(key, signal, true, k => (ch, seq) => protocol.remove(ch, seq, k)),
      release: signal => this.run(signal, async limit => {
        if (released) return
        if (id !== undefined) {
          await this.exchange(protocol.closeChannel(id), limit)
          this.channels.delete(id)
        }
        released = true
      })
    }
    return Object.freeze(handle)
  }
}
