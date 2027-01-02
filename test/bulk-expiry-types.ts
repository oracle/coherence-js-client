/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
import { type Session, type ExtendSession, type NamedMap, type NamedCache, type PofFrame } from '../lib'

export async function check (session: Session, native: ExtendSession, frames: Map<string, PofFrame>) {
  const entries = new Map([['one', 7]])
  const map: NamedMap<string, number> = session.getMap('values')
  const cache: NamedCache<string, number> = session.getCache('values')
  const encoded = cache.encoded()
  for (const target of [map, cache]) {
    await target.setAll(entries)
    await target.setAll(entries, undefined)
    await target.setAll(entries, 0)
    // @ts-expect-error gRPC bulk expiry is default-only
    await target.setAll(entries, 600)
    // @ts-expect-error -1 requests nonzero never-expire behavior
    await target.setAll(entries, -1)
    // @ts-expect-error zero must be a number
    await target.setAll(entries, '0')
  }
  await encoded.setAll(frames)
  await encoded.setAll(frames, undefined)
  await encoded.setAll(frames, 0)
  // @ts-expect-error gRPC encoded bulk expiry is default-only
  await encoded.setAll(frames, 600)
  // @ts-expect-error gRPC encoded writes also reject never-expire
  await encoded.setAll(frames, -1)
  await cache.set('one', 7, 600)
  await cache.setIfAbsent('one', 7, 0)
  const extend = await native.getMap<string, number>('values')
  await extend.setAll(entries, 600)
  await extend.setAll(entries, -1)
  await extend.encoded().setAll(frames, 600)
  await extend.encoded().setAll(frames, -1)
}
