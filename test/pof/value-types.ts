/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { Extractors, filter, Filters, pof, PofFrame, type NamedCache, type PofProperty } from '../../lib'

// Compile the documented public paths against the package declarations.
export const boxedId: PofProperty = { index: 1, name: 'id', type: 'Long', boxed: true }

export async function ranges (cache: NamedCache<string, bigint>): Promise<void> {
  const identity = Extractors.identity()
  await cache.keys(Filters.between(identity, 1n, 3n))
  await cache.keys(new filter.BetweenFilter(identity, 1n, 3n, undefined, false))
}

export async function check (cache: NamedCache<pof.Int16, pof.Float32>): Promise<void> {
  const id = new pof.Int16(1)
  await cache.set(id, new pof.Float32(0.1))
  const score: pof.Float32 | null = await cache.get(id)
  const data = new pof.UserType(10002, 2, [[0, 'Ada'], [1, 42n], [2, 'EUR']])
  const frame: PofFrame = pof.encode(data)
  const result = pof.decode(frame)
  console.log(result instanceof pof.UserType && result.fields, score?.value)
  // @ts-expect-error Different POF widths are distinct even for identical numeric values.
  await cache.set(id, new pof.Float64(1))
  // @ts-expect-error A single byte cannot replace a Short key.
  await cache.get(new pof.Octet(1))
}

export async function quantities (cache: NamedCache<pof.BigInteger, pof.Timestamp>): Promise<void> {
  const zone: pof.TimeZone = { hours: -3, minutes: 30 }
  const day = new pof.Date(2000, 2, 29)
  const clock = new pof.Time(3, 4, 5, 123456789, zone)
  const key = new pof.BigInteger(1n << 91n)
  await cache.set(key, new pof.Timestamp(day, clock))
  await cache.set(key, pof.Timestamp.fromDate(new Date(0)))
  // @ts-expect-error A Java Long key and BigInteger key are distinct.
  await cache.get(1n)
  const field: PofProperty = { index: 0, name: 'amounts', type: 'long[]' }
  pof.encode([new pof.CharArray(field.name), new pof.BooleanArray([false]), BigInt64Array.of(9007199254740993n)])
}
