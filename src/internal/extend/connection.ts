/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { Socket } from 'node:net'
import { UnsupportedOperationError } from '../../transport'
import { Peer } from './peer'
import { checked, type Route } from './route'
import { Keys } from './keys'
import { PofContext } from '../../pof-context'
import { PofFrame } from '../../pof-frame'
import * as protocol from './protocol'
export { UncertainMutationError } from './peer'

export type Command<T> = (channel: number, id: bigint, version: number) => protocol.Request<T>
export type Send = <T>(command: Command<T>, mutation?: boolean) => Promise<T>
export type Prime = (request: Command<void>, key: Buffer) => Promise<protocol.Change>
export interface CacheChannel {
  readonly timeout: number
  entry?: (change: protocol.Change) => void
  restore?: (send: Send, prime: Prime) => Promise<void>
  fence?: (keys?: Buffer[]) => () => void
  fail (reason: unknown): void
  keys: Keys
  check (): void
  guard (): () => void
  invalidateReads (): void
  lifecycle?: (kind: 'closed' | 'truncate' | 'destroy') => void
  execute<T> (action: (send: Send, limit: AbortSignal, prime: Prime) => Promise<T>, signal?: AbortSignal): Promise<T>
  destroy (signal?: AbortSignal): Promise<void>
  /** Absence is undefined. A stored null is a complete POF frame. */
  lookup (key: unknown, signal?: AbortSignal): Promise<PofFrame | undefined>
  put (key: unknown, value: () => PofFrame, signal?: AbortSignal, ttl?: number): Promise<PofFrame | null>
  remove (key: unknown, signal?: AbortSignal): Promise<PofFrame | null>
  release (signal?: AbortSignal): Promise<void>
}

export async function fenced<T> (channel: CacheChannel, keys: Buffer[] | undefined, run: () => Promise<T>) {
  const finish = channel.fence?.(keys)
  try { return await run() } finally { finish?.() }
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
    return { endpoint: this.current.endpoint, generation: this.generation, negotiated: this.current.negotiated }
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

  // A queue owns one non-migrating cache channel. Losing it requires a
  // fresh acquisition and index probe, even on a reconnecting session.
  async openQueue (name: string, signal: AbortSignal, notify: (event: protocol.Notification) => void) {
    const limit = AbortSignal.any([this.stopped, signal])
    const peer = await Peer.connect(this.#route, limit, this.track)
    try {
      const channel = await peer.acquire(name, limit, notify, this.#route.identity)
      limit.throwIfAborted()
      peer.stopped.throwIfAborted()
      return { peer, channel }
    } catch (error) {
      peer.stop(error)
      throw error
    }
  }

  // Discovery, trust and identity policy are shared. Protocols, pending
  // requests, socket lifetime and failures are independent of the cache peer.
  async topic<T extends { id: number }> (ensure: Command<T>, notify: (channel: number, body: Buffer) => boolean,
                                        signal: AbortSignal) {
    const limit = AbortSignal.any([this.stopped, signal])
    const peer = await Peer.connect(this.#route, limit, this.track, 'topic').catch(error => {
      if (error instanceof protocol.Rejected) throw new UnsupportedOperationError('getTopic on this proxy')
      throw error
    })
    try {
      const accepted = await peer.acquireTopic(ensure, notify, limit, this.#route.identity)
      limit.throwIfAborted()
      return { peer, ...accepted }
    } catch (error) {
      peer.stop(error)
      throw error
    }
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

  // A priming registration changes Java's persistent old-value behavior.
  // Keep the ordinary channel subscribed and close this temporary peer after
  // both the initial event and the registration ACK, in either order.
  private async prime (name: string, request: Command<void>, key: Buffer, limit: AbortSignal) {
    const peer = await Peer.connect(this.#route, limit, this.track)
    try {
      const initial = Promise.withResolvers<protocol.Change>()
      let received = false
      const id = await peer.acquire(name, limit, notice => {
        if (notice.kind !== 'entry') throw new Error('Extend priming channel retired')
        const change = notice.change
        if (!change.priming) return
        protocol.requireWire(!received && change.synthetic && !change.transformed &&
          change.id === 2 && key.equals(change.key))
        received = true
        initial.resolve(change)
      }, this.#route.identity)
      await peer.call(id, request, limit, false)
      const stop = AbortSignal.any([limit, peer.stopped])
      stop.throwIfAborted()
      const cancel = () => initial.reject(stop.reason)
      stop.addEventListener('abort', cancel, { once: true })
      try { return await initial.promise } finally { stop.removeEventListener('abort', cancel) }
    } finally {
      peer.stop()
    }
  }

  // The session owns one of these per local handle. Ensure and accept are
  // deferred until the first supported operation, inside the same queue slot.
  channel (name: string): CacheChannel {
    let binding: { generation: number, id: number } | undefined
    let released = false
    let readEpoch = 0
    const check = () => {
      this.closed.signal.throwIfAborted()
      if (released) throw new Error('Extend cache released')
    }
    const keys = new Keys(this.codec, this.#route.keyAssociation)
    // A full transfer owns a single queue slot, deadline and peer. A cookie
    // never crosses a channel boundary, even if a later generation reuses IDs.
    const execute = <T>(action: (send: Send, limit: AbortSignal, prime: Prime) => Promise<T>, signal?: AbortSignal) =>
      this.run(signal, async limit => {
        check()
        const peer = await this.connect(limit)
        if (binding?.generation !== this.generation) {
          const generation = this.generation
          const id = await peer.acquire(name, limit, notice => {
            if (this.current !== peer || released) return
            if (notice.kind === 'entry') {
              if (!handle.entry) throw new Error('Unexpected Extend entry')
              handle.entry(notice.change)
              return
            }
            if (notice.kind === 'no-storage') throw new Error('Extend storage coverage lost')
            if (notice.kind === 'truncate') readEpoch++
            if (notice.kind === 'closed') released = true
            handle.lifecycle?.(notice.kind)
          }, this.#route.identity)
          binding = { generation, id }
        }
        const { id } = binding
        const send: Send = (build, mutation = false) => {
          check()
          return peer.call(id, build, limit, mutation)
        }
        const prime: Prime = (request, key) => this.prime(name, request, key, limit)
        check()
        if (handle.restore) await handle.restore(send, prime)
        check()
        limit.throwIfAborted()
        return action(send, limit, prime)
      })
    const handle: CacheChannel = {
      keys, execute, check, timeout: this.timeout,
      invalidateReads: () => { readEpoch++ },
      guard: () => {
        const expected = binding
        const peer = this.current
        const epoch = readEpoch
        return () => {
          check()
          if (!expected || !peer || binding !== expected || this.current !== peer || epoch !== readEpoch) {
            throw new Error('Extend query generation changed')
          }
          peer.stopped.throwIfAborted()
        }
      },
      fail: reason => {
        if (!released && binding?.generation === this.generation) this.current?.stop(reason)
      },
      lookup: async (key, signal) => {
        check()
        signal?.throwIfAborted()
        const target = keys.freeze(key)
        return execute(send => send((ch, seq, version) => protocol.lookup(ch, seq, target.routed, version)), signal)
      },
      put: async (key, value, signal, ttl) => {
        check()
        signal?.throwIfAborted()
        const target = keys.freeze(key)
        const bytes = PofFrame.prototype.toBuffer.call(value())
        const command = (ch: number, seq: bigint, version: number) => protocol.put(ch, seq, target.routed, bytes, ttl, version)
        return fenced(handle, [target.frame], () => execute(send => send(command, true), signal))
      },
      remove: async (key, signal) => {
        check()
        signal?.throwIfAborted()
        const target = keys.freeze(key)
        const command = (ch: number, seq: bigint, version: number) => protocol.remove(ch, seq, target.routed, version)
        return fenced(handle, [target.frame], () => execute(send => send(command, true), signal))
      },
      destroy: signal => this.run(signal, async limit => {
        check()
        const peer = await this.connect(limit)
        if (binding?.generation === this.generation) await peer.release(binding.id, limit)
        binding = undefined
        await peer.destroy(name, limit)
        released = true
        handle.lifecycle?.('destroy')
      }),
      release: signal => this.run(signal, async limit => {
        if (released) return
        if (binding?.generation === this.generation) await this.current?.release(binding.id, limit)
        binding = undefined
        released = true
      })
    }
    return handle
  }
}
