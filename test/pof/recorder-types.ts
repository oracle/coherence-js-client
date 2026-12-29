/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */


import {
  aggregator, Aggregators, Filters, type NamedCache, type IndexLookupRecord,
  QueryRecord, type QueryPartial, type QueryStep
} from '../../lib'

export async function check (cache: NamedCache<string, object>): Promise<void> {
  const agent = Aggregators.record(aggregator.RecordType.TRACE)
  const plan = await cache.aggregate<QueryRecord>(Filters.greater('balance', 42n), agent)
  const mode: aggregator.RecordType = plan.type
  const partial: QueryPartial = plan.results[0]
  const step: QueryStep = partial.steps[0]
  const index: IndexLookupRecord = step.indexLookupRecords[0]
  const description: string | null = index.index
  const duration: bigint = step.durationMillis
  // @ts-expect-error The partition list is immutable.
  partial.partitions.push(9)
  // @ts-expect-error A Java long duration is not a JS number.
  const rounded: number = duration
}
