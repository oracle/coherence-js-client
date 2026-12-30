/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { PofFrame, NamedMap, NearCache, NearCacheOptions, NearCacheStats } from '../../lib'

// Check the consumer-facing declarations without opening a connection.
export async function check (map: NamedMap<string, number>): Promise<void> {
  const options: NearCacheOptions = {
    mode: 'invalidate', signal: new AbortController().signal, maxEntries: 256, maxBytes: 4096, ttlMillis: 10000, maxInFlight: 16
  }
  const near: NearCache<string, number> = await map.near(options)
  const one: number | null = await near.get('one')
  const other: number | null = await near.getOrDefault('other', 0)
  const many: Map<string, number> = await near.getAll(new Set(['one', 'two']))
  const stats: NearCacheStats = near.stats
  console.log(one, other, many, stats.hits, stats.residentBytes)
  // @ts-expect-error Counters are read-only snapshots.
  stats.misses = 0
  // @ts-expect-error Only invalidate-on-change is supported.
  await map.near({ mode: 'update' })
  // @ts-expect-error The key type comes from the underlying map.
  await near.get(1)
  // @ts-expect-error Defaults have the same type as the values.
  await near.getOrDefault('one', 'missing')
  // @ts-expect-error Writes go through the ordinary cache.
  await near.set('one', 2)
  await near.close()

  const raw: NearCache<string, PofFrame> = await map.encoded().near(options)
  const frame: PofFrame | null = await raw.get('one')
  const frames: Map<string, PofFrame> = await raw.getAll(['one'])
  console.log(frame?.toBuffer(), frames.size, raw.closed)
  // @ts-expect-error Lifetime is managed through close() and the backing handle.
  near.closed = true
  // @ts-expect-error Typed default values cannot be mixed into encoded reads.
  await raw.getOrDefault('one', 1)
  await raw.close()
}

export async function readers (map: NamedMap<number, string>) {
  const near = await map.near({ mode: 'present' })
  const raw = await map.encoded().near({ mode: 'auto' })
  const reader = map.readBundler({ maxSize: 10, delayMillis: 5 })
  const value: string | undefined | null = await reader.get(1, { deadline: new Date(), signal: AbortSignal.timeout(40) })
  // @ts-expect-error Wrong key type.
  await reader.get('one')
  reader.close()
  await Promise.all([near.close(), raw.close()])
  return value
}
