/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { NamedMap, NearCache, NearCacheOptions, NearCacheStats } from '../../lib'

// Check the consumer-facing declarations without opening a connection.
export async function check (map: NamedMap<string, number>): Promise<void> {
  const options: NearCacheOptions = {
    mode: 'invalidate', maxEntries: 256, maxBytes: 4096, ttlMillis: 10000, maxInFlight: 16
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
}
