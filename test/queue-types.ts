/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { type NamedQueue, type QueueOptions, type QueueOfferResult, QueueType, Session } from '../lib'

export async function check (session: Session, options: QueueOptions) {
  const fifo: NamedQueue<string> = await session.getQueue<string>('jobs')
  const paged = await session.getQueue<number>('numbers', QueueType.Paged, options)
  paged.on('destroyed', handle => { const state: boolean = handle.destroyed })
  const offer: QueueOfferResult = await paged.offerTail(0, options)
  if (offer.succeeded) {
    const index: bigint = offer.index
  } else {
    const reason: 'capacity' | 'rejected' = offer.reason
  }
  const next: number | null = await paged.pollHead(options)
  // @ts-expect-error FIFO does not expose deque operations
  await fifo.pollTail()
  // @ts-expect-error Values must match the queue type
  await fifo.offerTail(0)
  // @ts-expect-error Empty queues report null
  const empty: string = await fifo.peekHead()
  return next
}
