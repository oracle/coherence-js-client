/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { Socket } from 'node:net'
import { Peer } from './peer'
import { checked, type Route } from './route'
import { serializeKey } from '../../key-identity'
import { PofContext } from '../../pof-context'
import { PofFrame } from '../../pof-frame'
import * as protocol from './protocol'
export { UncertainMutationError } from './peer'

export interface CacheChannel {
  /** Absence is undefined. A stored null is a complete POF frame. */
  lookup (key: unknown, signal?: AbortSignal): Promise<PofFrame | undefined>
  put (key: unknown, value: () => PofFrame, signal?: AbortSignal): Promise<PofFrame | null>
  remove (key: unknown, signal?: AbortSignal): Promise<PofFrame | null>
  release (signal?: AbortSignal): Promise<void>
}

function deadline (millis: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(millis)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/** One admission queue across all generations. A loss invalidates queued
 * operations for the same generation. Only a new call may open a new peer. */
export class Connection {
  readonly #route: Route
  private current?: Peer
  private generation = 0
  private epoch = new AbortController()
  private readonly closed = new AbortController()
  private readonly ended = Promise.withResolvers<void>()
  private readonly sockets = new Set<Socket>()
  private readonly queue = new Set<() => void>()
  private busy = false
  onConnectivity?: (connected: boolean) => void

  private constructor (private readonly codec: PofContext, private readonly timeout: number, route: Route) {
    this.#route = route
  }

  static async open (port: number, codec = new PofContext(), signal?: AbortSignal, timeout = 10000) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('Invalid loopback port')
    const route = { address: checked({ host: '127.0.0.1', port }, false), reconnect: false }
    return Connection.establish(route, codec, signal, timeout)
  }

  static async establish (route: Route, codec: PofContext, signal: AbortSignal | undefined, timeout: number) {
    const s = new Connection(codec, timeout, route)
    try {
      await s.run(signal, limit => s.connect(limit))
      return s
    } catch (err) {
      s.close()
      await s.whenClosed
      throw err
    }
  }

  get stopped (): AbortSignal { return this.closed.signal }
  get whenClosed (): Promise<void> { return this.ended.promise }
  get profile () {
    if (this.stopped.aborted || !this.current) return undefined
    return { endpoint: this.current.endpoint, generation: this.generation, negotiated: protocol.versions }
  }

  private readonly track = (socket: Socket) => {
    this.sockets.add(socket)
    // A dial can be canceled outside the interval covered by events.once.
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      this.sockets.delete(socket)
      this.settle()
    })
  }

  private settle () {
    if (this.stopped.aborted && !this.busy && !this.sockets.size) this.ended.resolve()
  }

  close (cause: unknown = new Error('Extend session closed')): void {
    if (this.stopped.aborted) return
    this.closed.abort(cause)
    this.#route.identity?.fill(0)
    this.current?.stop(cause)
    for (const socket of this.sockets) socket.destroy()
    this.settle()
  }

  private async connect (limit: AbortSignal) {
    if (this.current) return this.current
    const peer = await Peer.connect(this.#route, limit, this.track)
    if (limit.aborted) peer.stop(limit.reason)
    peer.stopped.throwIfAborted()
    this.current = peer
    ++this.generation
    peer.stopped.addEventListener('abort', () => {
      if (this.current !== peer) return
      this.current = undefined
      const old = this.epoch
      this.epoch = new AbortController()
      old.abort(peer.stopped.reason)
      if (!this.#route.reconnect) this.close(peer.stopped.reason)
      else if (!this.stopped.aborted) this.onConnectivity?.(false)
    }, { once: true })
    if (this.generation > 1) this.onConnectivity?.(true)
    return peer
  }

  private async run<T> (signal: AbortSignal | undefined, operation: (limit: AbortSignal) => Promise<T>): Promise<T> {
    const limit = AbortSignal.any([deadline(this.timeout, signal), this.closed.signal, this.epoch.signal])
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
      } else {
        this.busy = false
        this.settle()
      }
    }
  }

  // The session owns one of these per local handle. Ensure and accept are
  // deferred until the first supported operation, inside the same queue slot.
  channel (name: string): CacheChannel {
    let binding: { generation: number, id: number } | undefined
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
        const peer = await this.connect(limit)
        if (binding?.generation !== this.generation) {
          const id = await peer.acquire(name, limit, this.#route.identity)
          binding = { generation: this.generation, id }
        }
        return peer.call(binding.id, build, limit, mutation)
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
        if (binding?.generation === this.generation) await this.current?.release(binding.id, limit)
        binding = undefined
        released = true
      })
    }
    return Object.freeze(handle)
  }
}
