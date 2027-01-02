/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { event, Extractors, type NamedMap } from '../lib'

export async function listenForLengths (map: NamedMap<string, string>, signal: AbortSignal) {
  const subscription: event.ProjectionSubscription = await map.listenProjected<number>(
    null, Extractors.extract('length()'), change => {
      const key: string = change.key
      const before: number | null = change.oldValue
      const after: number | null = change.newValue
      // @ts-expect-error the projection returns a length, not the original value
      const original: string | null = change.newValue
      return { key, before, after, original }
    }, signal)
  await subscription.close(signal)
}

export function listen (map: NamedMap<string, number>) {
  const options: event.MapListenerOptions = { priming: true, primingMode: 'listener', captureRejections: true }
  const listener = new event.MapListener<string, number>(options)
  const mode: 'shared' | 'listener' = listener.primingMode
  // @ts-expect-error only the two explicit priming modes are accepted
  new event.MapListener({ priming: true, primingMode: 'all' })
  // @ts-expect-error the selected mode is immutable
  listener.primingMode = mode
  listener.on(event.MapEventType.UPDATE, (change: event.MapEvent<string, number>) => {
    const priming: boolean = change.priming
    const synthetic: boolean = change.synthetic
    const expired: boolean | undefined = change.expired
    // @ts-expect-error v0 has no expiry flag
    const known: boolean = change.expired
    // @ts-expect-error metadata is read-only
    change.priming = false
    return { priming, synthetic, expired, known }
  })
  return map.addMapListener(listener, 'key')
}

import { CacheEventFilter, ConditionalExtractor, EventOrigin, Filters, PriorityFilter,
  PriorityProcessor, Processors, SafeComparator, SemiLiteEventFilter, ValueChangeEventFilter } from '../lib'

export async function controls (map: NamedMap<string, number>) {
  const listener = new event.MapListener<string, number>()
  const id = Extractors.identity()
  const predicate = Filters.greater(id, 0)
  const index = new ConditionalExtractor(predicate, id, false)
  await map.addIndex(index, true)
  await map.removeIndex(index)
  await map.addMapListener(listener, new CacheEventFilter(4, predicate, EventOrigin.Natural))
  await map.addMapListener(listener, new ValueChangeEventFilter(id))
  await map.addMapListener(listener, new SemiLiteEventFilter(2))
  await map.invoke('k', new PriorityProcessor(Processors.extract(id), { schedulingPriority: 2 }))
  await map.keys(new PriorityFilter(predicate))
  const keys: string[] = await map.keyPager(predicate, 3).next()
  const rows = await map.entryPager(predicate, 2, new SafeComparator()).page(1)
  return { keys, rows }
}
