/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { ClientReadableStream } from '@grpc/grpc-js'
import { addAbortListener } from 'node:events'
import { mutationFailure } from './mutation'

/**
 * A single, lazy query. Closing also interrupts a pending next() and makes
 * subsequent reads return done. Async iteration closes on an early break.
 */
export interface QueryIterator<T> extends AsyncGenerator<T, void> {
  close (): Promise<void>
  return (value?: void | PromiseLike<void>): Promise<IteratorResult<T, void>>
}

/** @internal Interrupt the current read before queuing the generator's return. */
export function queryIterator<T> (start: (signal: AbortSignal) => AsyncIterable<T>, external?: AbortSignal): QueryIterator<T> {
  const stop = new AbortController()
  const signal = external ? AbortSignal.any([external, stop.signal]) : stop.signal
  const closed = Symbol('closed')
  async function * iterate (): AsyncGenerator<T, void> {
    try {
      signal.throwIfAborted()
      for await (const row of start(signal)) {
        signal.throwIfAborted()
        yield row
      }
    } catch (error) {
      // A caller's AbortSignal must retain its reason. Only an explicit
      // iterator close translates to normal exhaustion.
      if (error !== closed) throw error
    }
  }
  const rows = iterate()
  const finish = rows.return.bind(rows)
  const retire = (value?: void | PromiseLike<void>) => {
    stop.abort(closed)
    return finish(value)
  }
  return Object.assign(rows, { return: retire, async close () { await retire() } })
}

/**
 * Pull directly from grpc-js's object-mode Readable. There is no second queue.
 * grpc-js pushes EOF and then emits a non-OK status as an error. Node's default
 * async iterator can throw that error before yielding previously received rows.
 * A private view, by contrast, must discard an interrupted snapshot immediately.
 */
export async function * readQuery<T> (call: ClientReadableStream<T>, signal?: AbortSignal,
                                      discardOnError = false): AsyncGenerator<T> {
  let wake: (() => void) | undefined
  let failure: Error | undefined
  let cancelled = false
  const notify = () => wake?.()
  const discard = () => {
    call.destroy()
    while (call.readableLength > 0) call.read()
    notify()
  }
  const cancel = () => {
    if (cancelled) return
    cancelled = true
    discard()
    if (!failure && !call.readableEnded) {
      // Destroying the readable alone doesn't stop the RPC. A cancellation
      // status can arrive after the iterator has removed its listeners.
      call.once('error', () => {})
      if (!call.errored) call.cancel()
    }
  }
  const fail = (error: Error) => {
    failure = mutationFailure(error) as Error
    if (discardOnError) {
      abort?.[Symbol.dispose]()
      discard()
    }
    notify()
  }
  // A synchronous destroy(error) sets destroyed during read(), but emits
  // the actual error on the next tick, before close. Keep listening for it.
  const closed = () => {
    if (!failure && !call.readableEnded && !cancelled) fail(new Error('Query stream closed before completion'))
  }
  const abort = signal && addAbortListener(signal, cancel)
  call.on('readable', notify)
  call.on('end', notify)
  call.on('close', closed)
  call.on('error', fail)
  try {
    while (true) {
      signal?.throwIfAborted()
      const row = call.read()
      if (row !== null) {
        yield row
      } else if (failure) {
        throw failure
      } else if (call.readableEnded) {
        return
      } else {
        await new Promise<void>(resolve => { wake = resolve })
        wake = undefined
      }
    }
  } finally {
    abort?.[Symbol.dispose]()
    call.off('readable', notify)
    call.off('end', notify)
    call.off('close', closed)
    call.off('error', fail)
    if (!call.readableEnded) cancel()
  }
}
