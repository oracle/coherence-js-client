/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { util } from './util'

/** Natural ordering with explicit placement of nulls in sorted queries and indexes. */
export class SafeComparator implements util.Comparator {
  readonly '@class' = 'comparator.SafeComparator'

  constructor (readonly nullFirst: boolean = true) {}
}
