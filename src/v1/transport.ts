/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { addAbortListener } from 'node:events'
import { type CallOptions, status } from '@grpc/grpc-js'
import type { Session } from '../session'
import { cacheMutations, mutationAttempt, UncertainMutationError } from '../mutation'
import { onConnectionLoss } from '../connection-lifecycle'
import { decode, encode, type Envelope, openStream, type Payload, type Protocol, type Reply, type SubChannel } from './protocol'

export const MAX_PENDING = 256
export const MAX_BUFFERED_BYTES = 16 * 1024 * 1024
const INIT = '1'

export class RequestError extends Error {
  constructor (message: string, readonly detail?: Buffer) {
    super(message)
  }
}

/** The proxy selected CacheService 1, which cannot maintain aggregations. */
export class ContinuousAggregationUnsupportedError extends Error {
  constructor () {
    super('Continuous aggregation requires CacheService protocol 2')
  }
}

type RequestOptions = { signal?: AbortSignal, deadline?: number | Date, callOptions?: CallOptions }

interface Request {
  mutation: boolean
  attempt?: { sent: boolean }
  deadline: number
  target?: number
  queued?: Payload
  response?: Reply
  consume?: (reply: Reply) => void
  resolve: (reply?: Reply) => void
  reject: (reason: unknown) => void
  cleanup: () => void
}

export function timeout (operation: string) {
  return Object.assign(new Error(operation + ' deadline exceeded'), { code: status.DEADLINE_EXCEEDED })
}

// setTimeout treats delays beyond a signed 32-bit integer as one millisecond.
export function alarm (deadline: number, expire: () => void): () => void {
  if (deadline === Infinity) return () => {}
  let timer: NodeJS.Timeout
  function schedule () {
    timer = setTimeout(() => {
      if (Date.now() < deadline) schedule()
      else expire()
    }, Math.min(deadline - Date.now(), 0x7fffffff))
  }
  schedule()
  return () => clearTimeout(timer)
}

/**
 * One subChannel generation. Proxy IDs, subscriptions and requests are valid
 * only on this instance. A replacement must ensure its own resources.
 * @internal
 */
export class Service {
  private readonly pending = new Map<string, Request>()
  private readonly events = new Map<number, { dispatch: (reply: Reply) => void }>()
  private stream?: SubChannel
  private failure?: Error
  private ready = false
  private blocked = false
  private buffered = 0
  private sequence = BigInt(INIT)
  private stopInit?: () => void

  constructor (private readonly session: Session, readonly protocol: Protocol,
               private readonly scope: string, private readonly format: string,
               private readonly connect = openStream, private readonly version: 1 | 2 = 1) {}

  peer (): string { return this.stream?.getPeer() ?? '' }
  authContext () { return this.stream?.getAuthContext() ?? null }

  get closed (): boolean { return !!this.failure }

  /** One internal dispatcher per ensured resource. An old disposer cannot remove a replacement. */
  listen (target: number, dispatch: (reply: Reply) => void): () => void {
    if (this.failure) throw this.failure
    if (this.events.has(target)) throw new Error('Duplicate v1 listener for ' + target)
    const registration = { dispatch }
    this.events.set(target, registration)
    return () => {
      if (this.events.get(target) === registration) this.events.delete(target)
    }
  }

  /** Zero or one reply by default. A synchronous consumer can process multiple
   * rows without buffering them or pausing unrelated requests on the stream. */
  async request (type: string, target?: number, message?: Payload, options: RequestOptions = {},
                 consume?: (reply: Reply) => void): Promise<Reply | undefined> {
    if (this.failure) throw this.failure
    const { signal } = options
    signal?.throwIfAborted()
    if (this.pending.size >= MAX_PENDING) throw new Error('Too many pending v1 requests')
    const { deadline: defaultDeadline, ...callOptions } = options.callOptions ?? this.session.callOptions()
    const deadline = Number(options.deadline ?? defaultDeadline ?? Infinity)
    if (!(deadline > Date.now())) throw timeout(type)
    const queued = encode(this.protocol, type, target, message)
    if (queued.value.length + this.buffered > MAX_BUFFERED_BYTES) throw new Error('v1 buffer limit exceeded')
    if (this.failure) throw this.failure
    signal?.throwIfAborted()

    const id = String(++this.sequence)
    const result = Promise.withResolvers<Reply | undefined>()
    const stop = alarm(deadline, () => this.reject(id, timeout(type)))
    const abort = signal && addAbortListener(signal, () => this.reject(id, signal.reason))
    this.pending.set(id, {
      deadline, queued, target, consume, resolve: result.resolve, reject: result.reject,
      mutation: this.protocol === 'CacheService' && cacheMutations.has(type),
      attempt: options.callOptions && mutationAttempt(options.callOptions),
      cleanup () {
        stop()
        abort?.[Symbol.dispose]()
      }
    })
    this.buffered += queued.value.length
    try {
      if (!this.stream) this.start(callOptions)
      this.flush()
    } catch (error) {
      this.close(error as Error)
    }
    return result.promise
  }

  private start (options: CallOptions): void {
    const stream = this.stream = this.connect(this.session, options)
    stream.on('error', error => this.close(error))
    stream.on('end', () => this.close(new Error(this.protocol + ' stream ended')))
    stream.on('close', () => this.close(new Error(this.protocol + ' stream closed')))
    stream.on('drain', () => {
      this.blocked = false
      this.flush()
    })
    stream.on('data', (response: Envelope) => {
      if (this.failure) return
      try {
        this.receive(response)
      } catch (error) {
        this.close(error as Error)
      }
    })
    this.stopInit = alarm(Date.now() + this.session.options.readyTimeoutInMillis,
      () => this.close(timeout(this.protocol + ' Init')))
    this.blocked = !stream.write({
      id: INIT, init: { scope: this.scope, format: this.format, protocol: this.protocol,
        protocolVersion: this.version, supportedProtocolVersion: 1 }
    })
  }

  private flush (): void {
    if (!this.ready || this.blocked || this.failure) return
    for (const [id, request] of this.pending) {
      const message = request.queued
      if (!message) continue
      // Drain and Init callbacks can run before an overdue timer. Never
      // release an expired mutation to the writer in that interval.
      if (request.deadline <= Date.now()) {
        this.reject(id, timeout(this.protocol))
        continue
      }
      request.queued = undefined
      this.buffered -= message.value.length
      if (request.mutation && request.attempt) request.attempt.sent = true
      try {
        if (!this.stream!.write({ id, message })) {
          this.blocked = true
          break
        }
      } catch (error) {
        this.close(error as Error)
        break
      }
    }
  }

  private initialize (response: Envelope): void {
    if (response.id === INIT && response.response === 'error') {
      throw new RequestError(response.error.message, response.error.error)
    }
    const selected = response.id === INIT && response.response === 'init' ? response.init.protocolVersion : undefined
    if (this.version === 2 && selected === 1) throw new ContinuousAggregationUnsupportedError()
    if (selected !== this.version) throw new Error('Invalid ' + this.protocol + ' v1 Init response')
    this.stopInit?.()
    this.ready = true
    this.flush()
  }

  private accept (request: Request, message: Payload): void {
    const reply = decode(this.protocol, message)
    // A cache response can omit its ID. Queue and topic replies must echo it.
    const omitted = this.protocol === 'CacheService' && reply.target === 0
    if (reply.type !== 'Message' || (request.target && !omitted && reply.target !== request.target)) {
      throw new Error('Unexpected ' + this.protocol + ' response or proxy ID')
    }
    if (request.consume) return request.consume(reply)
    if (request.response) throw new Error('Multiple replies to a unary v1 request')
    const bytes = reply.message?.value.length ?? 0
    if (this.buffered + bytes > MAX_BUFFERED_BYTES) throw new Error('v1 buffer limit exceeded')
    this.buffered += bytes
    request.response = reply
  }

  private receive (response: Envelope): void {
    if (response.response === 'heartbeat') return
    if (!this.ready) return this.initialize(response)
    const { id } = response
    if (id === '0') {
      if (response.response !== 'message') throw new Error('Invalid v1 event envelope')
      const event = decode(this.protocol, response.message)
      if (event.type === 'Message') throw new Error('Unexpected v1 response without a request ID')
      this.dispatch(event)
      return
    }
    const request = this.pending.get(id)
    if (!request) return // Late response to a retired request
    if (request.deadline <= Date.now()) {
      this.reject(id, timeout(this.protocol))
      return
    }
    if (request.queued) throw new Error('Response before v1 request dispatch')
    switch (response.response) {
      case 'complete':
        this.retire(id, request)
        request.resolve(request.response)
        return
      case 'error':
        this.reject(id, new RequestError(response.error.message, response.error.error))
        return
      case 'message':
        try {
          this.accept(request, response.message)
        } catch (error) {
          this.reject(id, error)
        }
        return
      default:
        throw new Error('Unexpected v1 envelope')
    }
  }

  protected dispatch (event: Reply): void {
    this.events.get(event.target)?.dispatch(event)
  }

  /** Withdraw unsent work for a retired resource. Dispatched calls still need their own terminal. */
  protected withdraw (target: number): void {
    for (const [id, request] of this.pending) {
      if (request.queued && request.target === target) this.reject(id, new Error('Resource retired before dispatch'))
    }
  }

  private retire (id: string, request: Request): void {
    this.pending.delete(id)
    this.buffered -= request.queued?.value.length ?? 0
    this.buffered -= request.response?.message?.value.length ?? 0
    request.cleanup()
  }

  private reject (id: string, error: unknown): void {
    const request = this.pending.get(id)
    if (request) {
      const failure = request.mutation && !request.queued && !(error instanceof RequestError)
        ? new UncertainMutationError(error, 'gRPC') : error
      this.retire(id, request)
      request.reject(failure)
    }
  }

  close (error = new Error(this.protocol + ' closed')): void {
    if (this.failure) return
    this.failure = error
    this.stopInit?.()
    for (const id of this.pending.keys()) this.reject(id, error)
    this.events.clear()
    this.stream?.cancel()
  }
}

const channels = new WeakMap<Session, Map<string | symbol, Service> | null>()

function activeServices (session: Session): Map<string | symbol, Service> {
  let services = channels.get(session)
  if (services === null || session.closed) throw new Error('Session is closing')
  if (!services) {
    services = new Map()
    channels.set(session, services)
  }
  return services
}

/** Keep private streams reachable for shutdown, even during a pending Destroy. */
export function trackService (session: Session, service: Service): () => void {
  const services = activeServices(session)
  const id = Symbol()
  services.set(id, service)
  const detach = onConnectionLoss(session, () => service.close(new Error('gRPC channel disconnected')))
  return () => { detach(); services.delete(id) }
}

/** A private protocol-2 cache ID namespace for one continuous aggregation call. */
export async function withAggregationStream<T> (session: Session, format: string,
                                                 run: (service: Service) => Promise<T>): Promise<T> {
  const service = new Service(session, 'CacheService', session.scope, format, openStream, 2)
  const detach = trackService(session, service)
  try {
    return await run(service)
  } finally {
    detach()
    service.close()
  }
}

/** Never share an initialized stream across protocols, scopes or serializers. */
export function serviceFor (session: Session, protocol: Protocol): Service {
  const services = activeServices(session)
  const key = JSON.stringify([protocol, session.scope, session.options.format])
  let service = services.get(key)
  if (!service || service.closed) {
    service = new Service(session, protocol, session.scope, session.options.format)
    services.set(key, service)
  }
  return service
}

export function closeServices (session: Session): void {
  const services = channels.get(session)
  channels.set(session, null)
  services?.forEach(service => service.close())
}
