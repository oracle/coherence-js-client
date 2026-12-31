/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

/** @internal Keep child references and leave malformed inputs for the wire validators. */
export function copyControlArray<T> (items: T[]): T[] {
  return Array.isArray(items) ? items.slice() : items
}
