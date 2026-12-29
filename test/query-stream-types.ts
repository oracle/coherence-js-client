/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import {
  Filters, InverseComparator, type MapEntry, type NamedMap, type QueryIterator, type QueryStreamOptions
} from '../lib'

export function check (map: NamedMap<number, string | null>, signal: AbortSignal) {
  const options: QueryStreamOptions = { comparator: new InverseComparator(), signal }
  const values: AsyncIterable<string | null> = map.streamValues(Filters.always(), options)
  const entries: AsyncIterable<MapEntry<number, string | null>> = map.streamEntries()
  const keys: AsyncIterable<number> = map.streamKeys(undefined, { signal })
  map.streamEntries(Filters.associatedWith(Filters.always(), 1), options)
  map.streamKeys(Filters.always().associatedWith(0))
  // @ts-expect-error The keySet RPC has no comparator.
  map.streamKeys(Filters.always(), { comparator: options.comparator })
  return { entries, keys, values }
}

export async function page (map: NamedMap<number, string | null>, signal: AbortSignal): Promise<void> {
  const entries = await map.entries()
  const rows: QueryIterator<MapEntry<number, string | null>> = entries.iterator({ signal })
  await rows.close()
  await (await map.keys())[Symbol.asyncIterator]().return()
  await (await map.values()).iterator().close()
  for await (const row of entries) {
    const key: number = row.key
    const value: string | null = row.value
    if (key && value) break
  }
  await map.streamKeys().close()
  await map.streamValues().return()
  // @ts-expect-error A paged query cannot request a comparator.
  entries.iterator({ comparator: new InverseComparator() })
}
