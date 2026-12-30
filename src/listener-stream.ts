/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { Deadline } from '@grpc/grpc-js'
import { addAbortListener, type EventEmitter } from 'node:events'
import type { MapListenerRequest, MapListenerResponse } from './grpc/messages_pb'

export interface ListenerCall extends EventEmitter {
  write (request: MapListenerRequest, done: (error?: Error | null) => void): void
  cancel (): void
}

export interface ListenerClient {
  events (): ListenerCall
  waitForReady (deadline: Deadline, callback: (error?: Error) => void): void
}

// grpc-js may deliver a cancellation error after teardown. Do not retain the
// retired generation just to absorb a late error.
function lateError (): void { /* stream already failed */ }

type Pending = {
  request: MapListenerRequest
  finish: (error?: Error) => void
}

/**
 * One generation of the listener stream. Serialize changes so an ACK
 * commits exactly one proposed membership before the next change observes it.
 * A new generation has its own queue, pending UID and transport callbacks.
 * @internal
 */
export class ListenerStream {
  private initialized!: Promise<ListenerCall>
  private tail!: Promise<unknown>
  private stream?: ListenerCall
  private pending?: Pending
  private waiting?: (error?: Error) => void
  private failure?: Error
  private detach?: () => void

  private constructor (private readonly timeout: number, private readonly lost: (error: Error) => void) {}

  get ready (): Promise<ListenerCall> { return this.initialized }

  static open (client: ListenerClient, readyTimeout: number, timeout: number,
               init: MapListenerRequest, receive: (response: MapListenerResponse) => void,
               restore: (stream: ListenerStream) => Promise<void>, lost: (error: Error) => void): ListenerStream {
    const generation = new ListenerStream(timeout, lost)
    generation.initialized = generation.connect(client, readyTimeout).then(async () => {
      generation.check()
      const stream = client.events()
      generation.stream = stream
      generation.attach(stream, receive)
      await generation.send(init)
      generation.check()
      await restore(generation)
      generation.check()
      return stream
    })
    generation.tail = generation.ready
    // The eager cache lifecycle subscription may have no application waiter.
    generation.ready.catch(error => generation.fail(error))
    return generation
  }

  private attach (stream: ListenerCall, receive: (response: MapListenerResponse) => void): void {
    const data = (message: MapListenerResponse) => { if (!this.failure) receive(message) }
    const fail = (error: Error) => this.fail(error)
    const end = () => this.fail(new Error('Listener stream ended'))
    const close = () => this.fail(new Error('Listener stream closed'))
    stream.on('data', data)
    stream.on('error', fail)
    stream.on('end', end)
    stream.on('close', close)
    this.detach = () => {
      stream.off('data', data)
      stream.off('error', fail)
      stream.off('end', end)
      stream.off('close', close)
      stream.on('error', lateError)
    }
  }

  private connect (client: ListenerClient, timeout: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = Number.isFinite(timeout)
        ? setTimeout(() => this.waiting?.(new Error('Listener connection timed out')), timeout)
        : undefined
      this.waiting = error => {
        clearTimeout(timer)
        this.waiting = undefined
        if (error) reject(error)
        else resolve()
      }
      try {
        client.waitForReady(Date.now() + timeout, error => this.waiting?.(error))
      } catch (error) {
        this.waiting(error as Error)
      }
    })
  }

  check (): void {
    if (this.failure) throw this.failure
  }

  /** Aborting a queued operation leaves the active operation alone. Once
   * written, the outcome is uncertain until ACK, so recover from committed state. */
  run (change: () => Promise<void>, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    let started = false
    const operation = this.tail.then(async () => {
      this.check()
      signal?.throwIfAborted()
      started = true
      await change()
    })
    this.tail = operation.catch(() => {})
    if (!signal) return operation
    return new Promise((resolve, reject) => {
      const abort = addAbortListener(signal, () => {
        if (started) this.fail(new Error('Listener change cancelled'))
        reject(signal.reason)
      })
      operation.then(resolve, reject).finally(() => abort[Symbol.dispose]())
    })
  }

  send (request: MapListenerRequest, settled?: (error?: Error) => void): Promise<void> {
    this.check()
    return new Promise((resolve, reject) => {
      const timer = Number.isFinite(this.timeout)
        ? setTimeout(() => this.fail(new Error('Listener acknowledgement timed out for ' + request.getUid())), this.timeout)
        : undefined
      this.pending = { request, finish: error => {
        clearTimeout(timer)
        this.pending = undefined
        settled?.(error)
        if (error) reject(error)
        else resolve()
      } }
      try {
        this.stream!.write(request, (error?: Error | null) => {
          if (error) this.fail(error)
        })
      } catch (error) {
        this.fail(error as Error)
      }
    })
  }

  acknowledge (response: MapListenerResponse): void {
    const error = response.getError()
    if (error && !error.getUid()) {
      this.fail(new Error(error.getMessage() || 'Listener stream rejected'))
      return
    }
    const pending = this.pending
    if (!pending) return
    const uid = pending.request.getUid()
    if (error?.getUid() === uid) {
      pending.finish(Object.assign(new Error(error.getMessage() || 'Listener request rejected'), { code: error.getCode() }))
      return
    }
    const ack = pending.request.getSubscribe() ? response.getSubscribed() : response.getUnsubscribed()
    if (ack?.getUid() === uid) pending.finish()
  }

  fail (error: Error): void {
    if (this.failure) return
    this.failure = error
    this.waiting?.(error)
    this.pending?.finish(error)
    this.detach?.()
    this.stream?.cancel()
    this.lost(error)
  }
}
