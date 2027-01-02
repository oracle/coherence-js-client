/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { filter } from './filters'
import { PofSerializer } from './pof'
import type { util } from './util'
import { ViewPredicate } from './view-predicate'

/** Each call starts a fresh LimitFilter query. gRPC requires the server paging fixes;
 * native Extend supports the bounded pass-through POF profile documented in README. */
export interface QueryPager<T> {
  page (number: number, signal?: AbortSignal): Promise<T[]>
  next (signal?: AbortSignal): Promise<T[]>
  previous (signal?: AbortSignal): Promise<T[]>
}

/** @internal Preserve both copies of the order, inside the filter and on the RPC. */
export class FrozenOrder implements util.Comparator {
  readonly '@class': string
  private readonly bytes: Buffer

  constructor (order: util.Comparator, serializer: util.Serializer) {
    if (!order?.['@class']?.startsWith('comparator.')) throw new TypeError('Expected a comparator')
    this['@class'] = order['@class']
    this.bytes = serializer.serializeControl?.('comparator', order) ?? serializer.serialize(order)
  }

  toJSON () { return JSON.parse(this.bytes.toString('utf8', 1)) }
  pof () { return new PofSerializer().deserialize(this.bytes) }
}

/** @internal Offset pages have no top or bottom anchor. */
export class PageFilter extends filter.Filter {
  constructor (readonly filter: ViewPredicate, readonly pageSize: number, readonly page: number,
               readonly comparator?: FrozenOrder) {
    super('util.filter.LimitFilter')
  }
}

/** @internal Advance the cursor only after clean completion. */
export function pager<T> (serializer: util.Serializer, source: filter.Filter, size: number,
                          order: util.Comparator | undefined,
                          query: (page: PageFilter, signal?: AbortSignal) => AsyncIterable<T>): QueryPager<T> {
  if (!Number.isInteger(size) || size < 1 || size > 0x7fffffff) throw new RangeError('Invalid page size')
  const condition = new ViewPredicate(source, serializer)
  const comparator = order === undefined ? undefined : new FrozenOrder(order, serializer)
  let busy = false
  let current = -1
  let done = false

  async function fetch (number: number, signal?: AbortSignal, advance = false): Promise<T[]> {
    if (busy) throw new Error('Page request already active')
    signal?.throwIfAborted()
    if (advance && done) return []
    if (!Number.isInteger(number) || number < 0 || number >= Math.floor(0x7fffffff / size)) {
      throw new RangeError('Page outside Java offset range')
    }
    busy = true
    try {
      const rows: T[] = []
      for await (const row of query(new PageFilter(condition, size, number, comparator), signal)) {
        if (rows.length === size) throw new Error('Server exceeded page size')
        rows.push(row)
      }
      signal?.throwIfAborted()
      current = number
      done = rows.length < size
      return rows
    } finally { busy = false }
  }
  return Object.freeze({
    page: (number: number, signal?: AbortSignal) => fetch(number, signal),
    next: (signal?: AbortSignal) => fetch(current + 1, signal, true),
    previous: (signal?: AbortSignal) => fetch(current - 1, signal)
  })
}
