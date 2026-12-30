/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { type CallOptions, Metadata } from '@grpc/grpc-js'
import { addAbortListener } from 'node:events'
import type { Session } from '../session'
import { openStream, pack, type Payload, type Reply } from './protocol'
import { alarm, MAX_BUFFERED_BYTES, MAX_PENDING, Service, timeout, trackService } from './transport'

export const cacheNS = 'coherence.cache.v1.'

/** One cache ID, scope and serializer for the lifetime of one subChannel. */
export class CacheChannel extends Service {
  private readonly detach: () => void
  private readonly waiting = new Set<(error?: Error) => void>()
  private waitingBytes = 0
  private cacheId?: number
  private lost?: Error
  private retired = false

  constructor (session: Session, name: string, format: string, options: CallOptions,
               headers = new Metadata(), private readonly onEvent?: (reply: Reply) => void,
               private readonly failed?: (error: Error) => void) {
    super(session, 'CacheService', session.scope, format, (source, call) => openStream(source, call, headers))
    this.detach = trackService(session, this)
    const ensure = pack(cacheNS + 'EnsureCacheRequest', { cache: name })
    // Each waiter owns its deadline. One impatient caller cannot retire the
    // shared Init/Ensure or extend another caller's budget.
    const deadline = Date.now() + session.options.readyTimeoutInMillis
    this.request('EnsureCache', undefined, ensure, { deadline, callOptions: options }).then(reply => {
      if (this.closed) return
      if (!reply || reply.target <= 0 || reply.message) throw new Error('Invalid EnsureCache ID or payload')
      this.cacheId = reply.target
      for (const ready of this.waiting) ready()
    }).catch(error => this.close(error))
  }

  protected override dispatch (reply: Reply): void {
    if (reply.target === this.cacheId) this.onEvent?.(reply)
  }

  // A peer may destroy the cache before this stream has sent its Destroy.
  // Drop unsent work but retain an already dispatched call for its terminal.
  withdrawDestroy (): void {
    this.retired = true
    if (this.cacheId) this.withdraw(this.cacheId)
    else this.close()
  }

  override close (error = new Error('CacheService closed')): void {
    if (this.closed) return
    this.lost = error
    this.detach()
    super.close(error)
    for (const ready of this.waiting) ready(error)
    this.failed?.(error)
  }

  async ensured (deadline: number, signal?: AbortSignal, size = 0): Promise<void> {
    signal?.throwIfAborted()
    if (this.lost) throw this.lost
    if (!(deadline > Date.now())) throw timeout('CacheService')
    if (this.cacheId) return
    if (this.waiting.size >= MAX_PENDING || this.waitingBytes + size > MAX_BUFFERED_BYTES) {
      throw new Error('CacheService pending request limit exceeded')
    }
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        if (!this.waiting.delete(finish)) return
        this.waitingBytes -= size
        stop()
        abort?.[Symbol.dispose]()
        if (error) reject(error)
        else resolve()
      }
      const stop = alarm(deadline, () => finish(timeout('CacheService')))
      const abort = signal && addAbortListener(signal, () => finish(signal.reason))
      this.waitingBytes += size
      this.waiting.add(finish)
    })
  }

  async execute (type: string, message: Payload | undefined, options: CallOptions,
                 signal?: AbortSignal, consume?: (reply: Reply) => void): Promise<Reply | undefined> {
    const deadline = Number(options.deadline ?? Infinity)
    await this.ensured(deadline, signal, message?.value.length)
    if (this.retired) throw new Error('Cache retired before dispatch')
    return this.request(type, this.cacheId, message, { deadline, signal, callOptions: options }, consume)
  }
}

export function complete (reply?: Reply): void {
  if (reply) throw new Error('Expected CacheService Complete without a payload')
}
