/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { QueueOptions } from '../../named-queue'

const maxPending = 256

export function budget (timeout: number, options: QueueOptions = {}) {
  const { signal, deadline } = options
  signal?.throwIfAborted()
  const ms = deadline === undefined ? timeout : Math.min(timeout, Number(deadline) - Date.now())
  if (!(ms > 0)) throw new DOMException('Extend deadline exceeded', 'TimeoutError')
  const timer = AbortSignal.timeout(Math.ceil(ms))
  return signal ? AbortSignal.any([signal, timer]) : timer
}

/** Waiting cancellation is local. Only an in-flight exchange can retire a peer. */
export class Serial {
  private readonly queue = new Set<() => void>()
  private busy = false

  async run<T> (limit: AbortSignal, action: () => Promise<T>): Promise<T> {
    limit.throwIfAborted()
    if (this.busy) {
      if (this.queue.size >= maxPending) throw new RangeError('Too many pending Extend calls')
      const turn = Promise.withResolvers<void>()
      const cancel = () => {
        if (this.queue.delete(turn.resolve)) turn.reject(limit.reason)
      }
      this.queue.add(turn.resolve)
      limit.addEventListener('abort', cancel, { once: true })
      try { await turn.promise } finally { limit.removeEventListener('abort', cancel) }
    }
    this.busy = true
    try {
      limit.throwIfAborted()
      return await action()
    } finally {
      const next = this.queue.values().next().value
      if (next) {
        this.queue.delete(next)
        next()
      } else this.busy = false
    }
  }
}
