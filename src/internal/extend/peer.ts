/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { once } from 'node:events'
import { isIP, Socket } from 'node:net'
import { checkServerIdentity, connect as secure } from 'node:tls'
import { checked, label, type Endpoint, type Route } from './route'
import * as protocol from './protocol'

export class UncertainMutationError extends Error {
  constructor (cause: unknown) {
    super('Extend mutation outcome is unknown', { cause })
    this.name = 'UncertainMutationError'
  }
}

class DialFailure extends Error {}
type Track = (socket: Socket) => void

async function dial (target: Endpoint, tls: Route['tls'], limit: AbortSignal, track: Track): Promise<Socket> {
  limit.throwIfAborted()
  const raw = new Socket()
  track(raw)
  try {
    raw.connect(target.port, target.host)
    await once(raw, 'connect', { signal: limit })
  } catch {
    raw.destroy()
    limit.throwIfAborted()
    throw new DialFailure('Cannot reach Extend endpoint')
  }
  try {
    if (target.subport) {
      // The Coherence socket multiplexer runs below TLS.
      const prefix = Buffer.alloc(8)
      prefix.writeUInt32BE(0x5ac1e000)
      prefix.writeUInt32BE(target.subport, 4)
      raw.write(prefix)
    }
    if (!tls) return raw
    const { serverName, context } = tls
    const socket = secure({
      socket: raw, secureContext: context, rejectUnauthorized: true,
      servername: isIP(serverName) ? undefined : serverName,
      checkServerIdentity: (_, certificate) => checkServerIdentity(serverName, certificate)
    })
    track(socket)
    await once(socket, 'secureConnect', { signal: limit })
    return socket
  } catch {
    raw.destroy()
    limit.throwIfAborted()
    throw new Error('Extend secure connection failed')
  }
}

// A peer owns all callbacks, channel IDs, correlations and partial replies for
// exactly one TCP connection. No pending request can migrate to another peer.
export class Peer {
  private next = BigInt(0)
  private service = 0
  private selected: protocol.Selection = Object.freeze({})
  private readonly channels = new Map<number, (event: protocol.Notification) => void>()
  private readonly closed = new AbortController()
  // A close or truncate can trail release or an acknowledged destroy.
  // Keep only recent channel IDs on this peer, never handles or callbacks.
  private readonly retired = new Set<number>()
  private topicNotice?: (body: Buffer) => boolean
  private receive?: (data: Buffer) => () => void
  readonly endpoint: string

  private constructor (private readonly socket: Socket, subport?: number) {
    this.endpoint = label({ host: socket.remoteAddress!, port: socket.remotePort!, subport })
    socket.on('error', () => this.stop(new Error('Extend socket failed')))
    socket.on('close', () => this.stop())
    const reader = new protocol.FrameReader()
    socket.on('data', (data: Buffer) => {
      try {
        let complete: (() => void) | undefined
        while (data.length) {
          const { body, used } = reader.read(data)
          data = data.subarray(used)
          if (!body) break
          if (!this.dispatchLifecycle(body)) {
            if (!this.receive) throw new Error('Unexpected Extend message')
            complete = this.receive(body)
          }
        }
        complete?.()
      } catch (err) { this.stop(err) }
    })
    if (socket.destroyed) this.stop()
  }

  private dispatchLifecycle (body: Buffer): boolean {
    if (this.topicNotice) return this.topicNotice(body)
    const event = protocol.lifecycle(body, this.selected.NamedCacheProtocol)
    if (!event) return false
    const handler = this.channels.get(event.id)
    if (!handler && this.retired.has(event.id)) return true
    if (!handler) throw new Error('Unknown Extend lifecycle channel')
    if (event.kind === 'closed') this.retire(event.id)
    handler(event)
    return true
  }

  private retire (id: number): void {
    if (!this.channels.delete(id)) return
    this.retired.add(id)
    if (this.retired.size > 1024) this.retired.delete(this.retired.values().next().value!)
  }

  get stopped (): AbortSignal { return this.closed.signal }
  get negotiated () {
    return Object.freeze({ messaging: this.selected.MessagingProtocol,
      cacheService: this.selected.CacheServiceProtocol, namedCache: this.selected.NamedCacheProtocol })
  }

  stop (error: unknown = new Error('Extend connection closed')): void {
    if (this.stopped.aborted) return
    this.closed.abort(error)
    this.socket.destroy()
  }

  static async connect (route: Route, limit: AbortSignal, track: Track,
                        profile: protocol.Profile = 'cache'): Promise<Peer> {
    const target = route.cluster ? await Peer.discover(route, limit, track) : route.address
    const result = await Peer.open(route, target, false, limit, track, profile)
    if (result instanceof Peer) return result
    // Validate the entire list before dialing. Only a TCP dial failure can
    // advance the list, never a second redirect or TLS/protocol refusal.
    const seen = new Set([label(target)])
    for (const candidate of result) {
      const key = label(checked(candidate, !!route.tls))
      if (seen.has(key)) throw new Error('Repeated Extend redirect')
      seen.add(key)
    }
    for (const candidate of result) {
      try {
        const peer = await Peer.open(route, candidate, true, limit, track, profile)
        if (peer instanceof Peer) return peer
        throw new Error('Recursive Extend redirect')
      } catch (err) {
        if (!(err instanceof DialFailure)) throw err
      }
    }
    throw new Error('No reachable Extend redirect')
  }

  private static async discover (route: Route, limit: AbortSignal, track: Track): Promise<Endpoint> {
    const peer = new Peer(await dial(route.address, undefined, limit, track), 3)
    try {
      await peer.exchange(protocol.openConnection(++peer.next, route, true), limit)
      const channel = await peer.exchange(protocol.openDirectory(++peer.next), limit)
      return await peer.exchange(protocol.locate(channel, ++peer.next, route.service!), limit)
    } finally {
      peer.stop()
    }
  }

  private static async open (route: Route, target: Endpoint, redirected: boolean,
                             limit: AbortSignal, track: Track, profile: protocol.Profile) {
    checked(target, !!route.tls)
    const peer = new Peer(await dial(target, route.tls, limit, track), target.subport)
    try {
      const selection = await peer.exchange(protocol.openConnection(++peer.next, route, false, redirected, profile), limit)
      if (Array.isArray(selection)) {
        peer.stop()
        return selection
      }
      peer.selected = selection
      peer.service = await peer.exchange(protocol.openService(++peer.next, route.identity, profile), limit)
      return peer
    } catch (err) {
      peer.stop(err)
      throw err
    }
  }

  private async exchange<T> (request: protocol.Request<T> | Buffer, signal: AbortSignal, mutation = false): Promise<T> {
    this.stopped.throwIfAborted()
    signal.throwIfAborted()
    const done = Promise.withResolvers<T>()
    const limit = AbortSignal.any([signal, this.stopped])
    const cancel = () => done.reject(limit.reason)
    limit.addEventListener('abort', cancel, { once: true })
    try {
      if (Buffer.isBuffer(request)) {
        this.socket.write(request, err => err ? done.reject(err) : done.resolve(undefined as T))
      } else {
        this.receive = body => {
          this.receive = undefined
          // Parse in wire order. Finish only after the rest of this chunk
          // has passed envelope checks, including duplicate reply detection.
          const value = request.read(body)
          return () => done.resolve(value)
        }
        this.socket.write(request.bytes)
      }
      return await done.promise
    } catch (err) {
      this.stop(err)
      // TLS can buffer data before reporting even a synchronous write error.
      if (mutation) throw new UncertainMutationError(err)
      throw err
    } finally {
      this.receive = undefined
      limit.removeEventListener('abort', cancel)
    }
  }

  // A Topics peer owns one dedicated channel in addition to its service.
  // Install the handler inside the ACK parser, before the next frame.
  async acquireTopic<T extends { id: number }> (
    ensure: (ch: number, id: bigint, version: number) => protocol.Request<T>,
    notify: (channel: number, body: Buffer) => boolean, limit: AbortSignal, token?: Buffer
  ) {
    const info = await this.call(this.service, ensure, limit, false)
    protocol.requireWire(info.id !== this.service)
    const accept = protocol.acceptChannel(++this.next, info.id, token)
    await this.exchange({
      bytes: accept.bytes,
      read: body => {
        accept.read(body)
        this.topicNotice = frame => notify(info.id, frame)
      }
    }, limit)
    this.stopped.throwIfAborted()
    return { info, service: this.service }
  }

  async acquire (name: string, limit: AbortSignal, event: (notice: protocol.Notification) => void, token?: Buffer): Promise<number> {
    const id = await this.exchange(protocol.ensureCache(this.service, ++this.next, name), limit)
    try {
      if (id === this.service || this.channels.has(id)) throw new Error('Duplicate Extend channel')
      const accept = protocol.acceptChannel(++this.next, id, token)
      return await this.exchange({
        bytes: accept.bytes,
        read: body => {
          accept.read(body)
          // A notice in the same packet after this ACK belongs to the new handle.
          this.retired.delete(id)
          this.channels.set(id, event)
          return id
        }
      }, limit)
    } catch (err) {
      this.stop(err)
      throw err
    }
  }

  destroy (name: string, limit: AbortSignal) {
    return this.exchange(protocol.destroy(this.service, ++this.next, name), limit, true)
  }

  async release (channel: number, limit: AbortSignal): Promise<void> {
    await this.exchange(protocol.closeChannel(channel), limit)
    this.retire(channel)
  }

  call<T> (channel: number, build: (ch: number, id: bigint, version: number) => protocol.Request<T>, limit: AbortSignal, mutation: boolean) {
    return this.exchange(build(channel, ++this.next, this.selected.NamedCacheProtocol), limit, mutation)
  }
}
