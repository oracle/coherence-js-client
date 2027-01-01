import { Aggregators as A, Extractors, Filters, InverseComparator, NamedCache } from '../../lib'

async function numeric (cache: NamedCache<string, unknown>) {
  const id = Extractors.identity()
  const sum: bigint | null = await cache.aggregate(A.longSum(id))
  const average: number | null = await cache.aggregate(A.doubleAverage(id))
  const selected: bigint | null = await cache.aggregate(['key'], A.longMax(id))
  const filtered: number | null = await cache.aggregate(Filters.always(), A.doubleMin(id))
  const word: string | null = await cache.aggregate(A.comparableMin<string>(id, new InverseComparator()))
  const prioritized: bigint | null = await cache.aggregate(A.priority(A.longMax(id)))
  // @ts-expect-error Long results are bigint, not number.
  const lossy: number | null = await cache.aggregate(A.longSum(id))
  // @ts-expect-error Empty numeric selections remain nullable.
  const nonNull: bigint = await cache.aggregate(A.longMin(id))
  // @ts-expect-error Comparator extrema require an explicit order.
  A.comparableMax(id)
}
