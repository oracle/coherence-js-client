/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
import { Aggregators, Extractors, Filters, type ContinuousAggregation, type ContinuousAggregationOptions,
  type NamedCache, type NamedMap } from '../lib'

export async function check (scores: NamedMap<string, number>, cache: NamedCache<string, number>) {
  const options: ContinuousAggregationOptions = { signal: AbortSignal.timeout(1000), deadline: Date.now() + 500 }
  const predicate = Filters.greater(Extractors.identity(), 10)
  const count: ContinuousAggregation<number> = scores.continuousAggregation<number>(predicate, Aggregators.count())
  await count.register(options)
  const result: number | null = await count.query({ deadline: new Date() })
  await count.remove()
  const values = cache.continuousAggregation<number[]>(predicate, Aggregators.distinct(Extractors.identity()))
  const distinct: number[] | null = await values.query()
  console.log(result, distinct)
  // @ts-expect-error Empty results are nullable.
  console.log((await count.query()).toFixed())
  // @ts-expect-error An absolute deadline is a number or Date.
  await count.register({ deadline: 'tomorrow' })
  // @ts-expect-error Removal is explicit.
  await count.close()
}
