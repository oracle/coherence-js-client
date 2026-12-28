/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import {
  ChainedComparator, ExtractorComparator, Extractors, Filters, InverseComparator,
  type NamedCache, SafeComparator
} from '../../lib'

export async function check (cache: NamedCache<string, object>): Promise<void> {
  const chain = new ChainedComparator([
    new ExtractorComparator(Extractors.extract('balance')),
    new InverseComparator(new ExtractorComparator('owner'))
  ] as const)
  await cache.entries(Filters.always(), new SafeComparator(chain, false))
  await cache.values(Filters.always(), new SafeComparator(false))
  // @ts-expect-error A property index is not a value extractor.
  await cache.values(Filters.always(), new ExtractorComparator(123))
  // @ts-expect-error Comparator chains expose a read-only sequence.
  chain.comparators.reverse()
}
