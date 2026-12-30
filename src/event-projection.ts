/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { extractor } from './extractors'
import { filter } from './filters'
import { ViewPredicate, validateValueExtractor, validateViewPredicate } from './view-predicate'

/** @internal Only a full listener can request a server-side projection. */
export class EventProjection extends filter.Filter {
  readonly filter: filter.MapEventFilter<unknown, unknown>
  readonly transformer: {
    '@class': string
    extractorOld: extractor.ValueExtractor
    extractorNew: extractor.ValueExtractor
  }

  constructor (predicate: filter.Filter | null, property: extractor.ValueExtractor, mask = filter.MapEventFilter.ALL) {
    super('util.filter.MapEventTransformerFilter')
    const source = predicate ?? filter.AlwaysFilter.INSTANCE
    if (!(source instanceof ViewPredicate)) validateViewPredicate(source)
    validateValueExtractor(property, 'projection')
    this.filter = new filter.MapEventFilter(mask, source)
    this.transformer = {
      '@class': 'util.transformer.ExtractorEventTransformer',
      extractorOld: property,
      extractorNew: property
    }
  }
}
