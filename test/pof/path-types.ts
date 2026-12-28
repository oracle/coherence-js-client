/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */


import { extractor, Extractors, Filters, Processors, type NamedCache } from '../../lib'

export async function check (cache: NamedCache<string, object>): Promise<void> {
  const path = [0, 1] as const
  const balance: extractor.PofExtractor = Extractors.pof(path, 'Long')
  await cache.keys(Filters.greater(balance, 41n))
  await cache.invoke('k', Processors.extract(Extractors.key()))
  await cache.invoke('k', Processors.update(new extractor.PofUpdater(path), 43n))
  // @ts-expect-error A property name is not a POF path.
  Processors.update(new extractor.PofUpdater('balance'), 43n)
  // @ts-expect-error Only supported Java type hints are legal.
  Extractors.pof(1, 'bigint')
  // @ts-expect-error Paths are immutable.
  balance.path[0] = 3
}
