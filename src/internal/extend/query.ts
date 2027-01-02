/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { ChainedComparator, ExtractorComparator, InverseComparator, SafeComparator, validateValueComparator } from '../../comparators'
import { filter, Filters } from '../../filters'
import { extractor } from '../../extractors'
import type { MapEntry, QueryStreamOptions } from '../../named-cache-client'
import { queryIterator } from '../../query-stream'
import type { util } from '../../util'
import type { Requests } from './requests'
import type { Row } from './operations'
import { Float32, Float64, Int16, Octet } from '../../pof-values'

type Compare = (left: unknown, right: unknown) => number

function scalar (v: unknown) {
  if (v instanceof Float32 || v instanceof Float64 || v instanceof Int16 || v instanceof Octet) return v.value
  if (v === null || typeof v === 'number' || typeof v === 'bigint' || typeof v === 'string' || typeof v === 'boolean') return v
  throw new TypeError('Expected an ordered scalar or null')
}

const natural: Compare = (left, right) => {
  const a = scalar(left)
  const b = scalar(right)
  if (Object.is(a, b)) return 0
  if (a === null || b === null) return a === null ? -1 : 1
  if (typeof a !== typeof b) throw new TypeError('Incompatible scalar types')
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.isNaN(a) ? 1 : -1
  if (a === b) return Object.is(a, -0) ? -1 : 1
  return a < b ? -1 : 1
}

function path (property: extractor.ValueExtractor): string[] {
  if (property instanceof extractor.IdentityExtractor) return []
  if (property instanceof extractor.ChainedExtractor) return property.extractors.flatMap(path)
  if (property instanceof extractor.UniversalExtractor && !property['name'].includes('(')) return [property['name']]
  throw new TypeError('Expected direct fields for local ordering')
}

function compare (order?: util.Comparator): Compare {
  if (order === undefined) return natural
  if (order instanceof ChainedComparator) {
    const steps = order.comparators.map(compare)
    return (a, b) => {
      for (const step of steps) {
        const result = step(a, b)
        if (result) return result
      }
      return 0
    }
  }
  if (order instanceof InverseComparator) {
    const step = compare(order.comparator)
    return (a, b) => step(b, a)
  }
  if (order instanceof SafeComparator) {
    const step = compare(order.comparator)
    const nullOrder = order.nullFirst ? -1 : 1
    return (a, b) => {
      if (a === null) return b === null ? 0 : nullOrder
      return b === null ? -nullOrder : step(a, b)
    }
  }
  if (!(order instanceof ExtractorComparator)) throw new TypeError('Unsupported local comparator')
  const fields = path(order.extractor)
  const rank = (item: unknown) => {
    for (const name of fields) {
      if (item === null) return null
      const field = Object.getOwnPropertyDescriptor(item, name)
      if (!field || !('value' in field)) throw new TypeError('Expected an own data field for local ordering')
      item = field.value
    }
    return item
  }
  return (a, b) => natural(rank(a), rank(b))
}

export type QueryRow<K, V> = MapEntry<K, V> & { bytes: Buffer }

/** Query 41 transfers keys or entries. Retain key bytes for membership and deterministic
 * local ties, including when the caller asks for values alone. */
export class Queries<K, V> {
  constructor (private readonly requests: Requests<K, V>, private readonly active: () => boolean) {}

  async read (predicate: filter.Filter = Filters.always(), options: QueryStreamOptions = {}, keysOnly = false) {
    if (!this.active()) throw new Error('Extend cache inactive')
    options.signal?.throwIfAborted()
    if (!(predicate instanceof filter.Filter)) throw new TypeError('Expected a filter')
    const { comparator, signal } = options
    if (comparator !== undefined) validateValueComparator(comparator)
    const order = comparator === undefined ? undefined : compare(comparator)
    const target = this.requests.select(predicate, true)
    const result = keysOnly ? await this.requests.scan(target, true, undefined, signal)
      : await this.requests.scan(target, false, undefined, signal)
    const rows = result.rows.map(row => {
      result.check()
      const bytes = row.key
      const [, key] = this.requests.space.read<K>(bytes)
      const v = keysOnly ? undefined : this.requests.codec.deserialize((row as Row).value.toBuffer())
      result.check()
      return { key, value: v as V, bytes }
    })
    if (order) {
      for (const row of rows) order(row.value, row.value)
      rows.sort((a, b) => order(a.value, b.value) || a.bytes.compare(b.bytes))
    }
    result.check()
    return { rows, check: result.check }
  }

  stream<T> (project: (row: QueryRow<K, V>) => T, predicate?: filter.Filter, options: QueryStreamOptions = {}, keysOnly = false) {
    if (keysOnly && options.comparator !== undefined) throw new TypeError('Key queries do not support a comparator')
    const read = this.read.bind(this)
    return queryIterator(async function * (signal) {
      const result = await read(predicate, { comparator: options.comparator, signal }, keysOnly)
      for (const row of result.rows) {
        result.check()
        yield project(row)
      }
    }, options.signal)
  }

  async collection<T> (project: (row: QueryRow<K, V>) => T, matches: (row: QueryRow<K, V>, value: T) => boolean,
                       predicate?: filter.Filter, comparator?: util.Comparator, keysOnly = false): Promise<util.PagedRemoteSet<T>> {
    if (!this.active()) throw new Error('Extend cache inactive')
    const read = (signal?: AbortSignal) => this.read(predicate, { comparator, signal }, keysOnly)
    // Filtered collections materialize now. Each unfiltered async iterator
    // starts a fresh transfer and does not share cookie state.
    const local = predicate === undefined ? undefined : await read()
    const iterator = (options?: { signal?: AbortSignal }) => queryIterator(async function * (signal) {
      const result = local ?? await read(signal)
      for (const row of result.rows) {
        result.check()
        yield project(row)
      }
    }, options?.signal)
    return {
      get size () {
        return Promise.resolve(local ?? read()).then(result => { result.check(); return result.rows.length })
      },
      async has (value) {
        const result = local ?? await read()
        result.check()
        return result.rows.some(row => {
          result.check()
          const found = matches(row, value)
          result.check()
          return found
        })
      },
      clear: () => Promise.resolve(false),
      delete: () => Promise.resolve(false),
      * [Symbol.iterator] () {
        if (!local) throw new TypeError('Use async iteration for unfiltered Extend collections')
        local.check()
        for (const row of local.rows) {
          local.check()
          yield project(row)
        }
      },
      iterator,
      [Symbol.asyncIterator]: iterator
    }
  }
}
