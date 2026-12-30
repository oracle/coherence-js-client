/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { Extractors, Filters } from '../../lib'
import type { ContinuousKeySet, NamedCache, ProjectedView, ViewIndex, ViewListener, ViewMetrics, ViewOptions, ViewState } from '../../lib'

// Compile against the generated public declarations. Do not execute this file.
export async function check (cache: NamedCache<number, string>, options: ViewOptions): Promise<void> {
  const view = await cache.view(Filters.always(), options)
  const state: ViewState = view.state
  const count: number = view.size
  const metrics: ViewMetrics = view.metrics
  const value: string | null | undefined = view.get(1)
  const present: boolean = view.has(1)
  const listener: ViewListener = snapshot => console.log(snapshot.lastCause)
  view.on('state', listener).once('reset', listener)
  view.on('reset', snapshot => console.log(snapshot.lastCause))
  view.off('state', listener).removeListener('reset', listener)
  // @ts-expect-error View listeners receive metrics, not individual entries.
  view.on('state', (value: string) => console.log(value))
  console.log(state, count, metrics, value, present)
  for await (const row of view) {
    const entry: readonly [number, string | null] = row
    console.log(entry)
    // @ts-expect-error Rows are read-only.
    row[1] = 'changed'
  }
  // @ts-expect-error The key is numeric.
  view.get('1')
  // @ts-expect-error A local read can miss or contain null.
  const required: string = view.get(1)
  // @ts-expect-error A view cannot write to the backing map.
  view.set(1, required)
  // @ts-expect-error No deletion.
  view.delete(1)
  // @ts-expect-error No bulk mutation.
  view.clear()
  // @ts-expect-error No mutable cache handle.
  view.cache.destroy()
  // @ts-expect-error The local entry count is read-only.
  view.size = 0
  // @ts-expect-error Metrics are read-only snapshots.
  view.metrics.resyncCount++
  // @ts-expect-error No arbitrary event names.
  view.on('insert', () => {})
  const stream = view.changes({ maxPending: 300, maxBytes: 4096, signal: options.signal })
  for await (const change of stream) {
    if (change.kind === 'update') console.log(change.key.toFixed(), change.oldValue?.length, change.newValue?.length)
    // @ts-expect-error The synchronized marker has no row.
    if (change.kind === 'synchronized') console.log(change.key)
    // @ts-expect-error A deletion has no new value.
    if (change.kind === 'delete') console.log(change.newValue)
  }
  await stream.close()
  // @ts-expect-error Only projected views expose a local equality index.
  view.index()
  await view.close()
  const keys: ContinuousKeySet<number> = await cache.keyView(Filters.present(), options)
  const cursor: AsyncIterableIterator<number> = keys.on('reset', listener).keys()
  for await (const key of keys) console.log(key.toFixed(), keys.has(key), cursor)
  // @ts-expect-error A membership view has no value lookups.
  keys.get(1)
  // @ts-expect-error Keys only, no entry pairs.
  keys.entries()
  // @ts-expect-error No mutations.
  keys.add(1)
  // @ts-expect-error No projection in a membership view.
  keys.index()
  for await (const change of keys.changes()) {
    // @ts-expect-error No values on keys-only changes.
    if (change.kind === 'insert') console.log(change.newValue)
  }
  await keys.close()
  const projected = await cache.projectedView(Filters.present(), text => text === null ? null : text.length, options)
  const length: number | null | undefined = projected.get(1)
  const typed: ProjectedView<number, number> = projected
  const index: ViewIndex<number, number> = typed.index({ maxBytes: 1024 })
  const matching: readonly number[] = index.keys(1)
  console.log(index.keys(null), matching, index.closed, index.generation, index.residentBytes)
  // @ts-expect-error The index matches projected numbers, not source strings.
  projected.index().keys('foo')
  // @ts-expect-error Local keys are read-only.
  index.keys(2).push(3)
  index.close()
  console.log(length)
  for await (const change of projected.changes()) {
    if (change.kind === 'insert') console.log(change.generation, change.newValue?.toFixed())
  }
  // @ts-expect-error The retained value is the projection.
  projected.get(1)?.toUpperCase()
  // @ts-expect-error A stored null can match the predicate.
  await cache.projectedView(Filters.always(), (value: string) => value.length)
  // @ts-expect-error Asynchronous projections are unsupported.
  await cache.projectedView(Filters.always(), value => Promise.resolve(value))
  // @ts-expect-error A missing return value is not a projection.
  await cache.projectedView(Filters.always(), () => {})
  await projected.close()
}

export async function query (cache: NamedCache<number, string>): Promise<void> {
  const keys = await cache.keyView(Filters.always())
  const ids: readonly number[] = keys.select(k => k > 5)
  const labels = await cache.extractedView<string>(Filters.always(), Extractors.identity())
  const selected = labels.select((key, label) => ids.includes(key) && label !== null)
  const more: readonly number[] = labels.index().rangeKeys('abc', 'z', false)
  // @ts-expect-error range bounds must match the result
  labels.index().rangeKeys(1, 2)
  const write = await cache.writableView(Filters.equal(Extractors.key(), 1))
  const applied: boolean = await write.set(1, 'one')
  if (applied) await write.delete(1)
  console.log(selected, more)
  await Promise.all([write.close(), labels.close(), keys.close()])
}
