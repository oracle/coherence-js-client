/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { BinaryQuantIndex, ByteVector, DocumentChunk, FloatVector, SimilaritySearch, Filters } from '../../lib'
import type { NamedCache, QueryResult } from '../../lib'

// Compile the documented public API against the emitted client declarations.
export async function check (cache: NamedCache<bigint, DocumentChunk>): Promise<void> {
  const query = new FloatVector([1, 0])
  await cache.set(1n, new DocumentChunk('first', { page: 1 }, query))
  const index = new BinaryQuantIndex('vector')
  await cache.addIndex(index)
  const search = new SimilaritySearch('vector', query, 1, { algorithm: 'innerProduct', bruteForce: true })
  const rows: QueryResult<bigint, DocumentChunk>[] = await cache.aggregate(search)
  const byKey: typeof rows = await cache.aggregate([1n], search)
  const byFilter: typeof rows = await cache.aggregate(Filters.always(), search)
  const distance: number = rows[0].distance
  const text: string | undefined = rows[0].value?.text
  await cache.removeIndex(index)
  // @ts-expect-error Result keys retain the cache's key type.
  const invalid: string = rows[0].key
  console.log(distance, text, byKey, byFilter, invalid)
  // @ts-expect-error A document accepts only a float vector.
  await cache.set(2n, new DocumentChunk('first', {}, new ByteVector([1, 0])))
  // @ts-expect-error An unknown algorithm is never a valid search option.
  await cache.aggregate(new SimilaritySearch('vector', query, 1, { algorithm: 'unsupported' }))
}
