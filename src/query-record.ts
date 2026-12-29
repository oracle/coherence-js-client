/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { aggregator } from './aggregators'
import { defaultPofLimits } from './pof-limits'
import type { PofValue } from './pof'

/** One index considered for a filter. Null means no matching index was available. */
export interface IndexLookupRecord {
  readonly extractor: string
  readonly index: string | null
  readonly ordered: boolean
}

/** One EXPLAIN estimate or TRACE measurement. A step may contain nested filters. */
export interface QueryStep {
  readonly filter: string
  readonly efficiency: number
  readonly keySetSizePre: number
  readonly keySetSizePost: number
  readonly durationMillis: bigint
  readonly indexLookupRecords: readonly IndexLookupRecord[]
  readonly subSteps: readonly QueryStep[]
}

/** Coherence can merge equivalent partial results from several storage members. */
export interface QueryPartial {
  readonly partitionCount: number
  /** Ascending partition IDs. */
  readonly partitions: readonly number[]
  readonly steps: readonly QueryStep[]
}

/** Immutable result of a native POF QueryRecorder aggregation. */
export class QueryRecord {
  private constructor (readonly type: aggregator.RecordType, readonly results: readonly QueryPartial[]) {
    Object.freeze(this)
  }

  /** @internal Read built-in types directly, without dispatching application readers. */
  static decode (root: PofValue, expected?: aggregator.RecordType): QueryRecord {
    const fields = record(root, 260, 2)
    const mode = integer(fields.get(0))
    if ((mode !== aggregator.RecordType.EXPLAIN && mode !== aggregator.RecordType.TRACE) ||
        (expected !== undefined && mode !== expected)) {
      throw new TypeError('Unexpected POF QueryRecorder mode')
    }
    let count: number | undefined
    const seen = new Set<number>()
    const results = collection(fields.get(1), value => {
      const partial = record(value, 261, 2)
      const partitionSet = partitions(partial.get(0))
      if (count !== undefined && count !== partitionSet.partitionCount) throw new TypeError('Inconsistent partition count')
      count = partitionSet.partitionCount
      for (const id of partitionSet.partitions) {
        if (seen.has(id)) throw new TypeError('Overlapping query partitions')
        seen.add(id)
      }
      return Object.freeze({ ...partitionSet, steps: collection(partial.get(1), step) })
    })
    return new QueryRecord(mode, results)
  }
}

type Field = PofValue | undefined

function record (value: Field, id: number, size: number): Map<number, PofValue> {
  if (value?.type !== 'UserType' || value.typeId !== id || value.version !== 0 ||
      value.fields.some(([index]) => index >= size)) {
    throw new TypeError('Expected POF query record ' + id + ' version 0')
  }
  return new Map(value.fields)
}

function integer (value: Field): number {
  if (value?.type === 'Integer') return value.value
  if (value?.type === 'Compact' && typeof value.value === 'number' && Number.isInteger(value.value)) return value.value
  throw new TypeError('Expected POF query integer')
}

// Coherence omits zero primitive fields and uses compact constants for small numbers.
function primitive (value: Field): number {
  return value === undefined ? 0 : integer(value)
}

function description (value: Field): string {
  if (value?.type === 'String') return value.value
  if (value?.type === 'Compact' && value.value === '') return ''
  throw new TypeError('Expected POF query description')
}

function collection<T> (value: Field, read: (item: PofValue) => T): readonly T[] {
  if (value?.type === 'Compact' && Array.isArray(value.value)) return Object.freeze([])
  if (value?.type !== 'List') throw new TypeError('Expected POF query collection')
  return Object.freeze(value.value.map(read))
}

function lookup (value: PofValue): IndexLookupRecord {
  const fields = record(value, 263, 3)
  const index = fields.get(1)
  const ordered = fields.get(2)
  if (ordered && ordered.type !== 'Boolean' && !(ordered.type === 'Compact' && typeof ordered.value === 'boolean')) {
    throw new TypeError('Expected POF query ordering flag')
  }
  return Object.freeze({
    extractor: description(fields.get(0)),
    index: !index || index.type === 'null' ? null : description(index),
    ordered: ordered?.value === true
  })
}

function step (value: PofValue): QueryStep {
  const fields = record(value, 262, 7)
  const duration = fields.get(4)
  return Object.freeze({
    filter: description(fields.get(0)),
    efficiency: primitive(fields.get(1)),
    keySetSizePre: primitive(fields.get(2)),
    keySetSizePost: primitive(fields.get(3)),
    durationMillis: duration?.type === 'Long' ? duration.value : BigInt(primitive(duration)),
    indexLookupRecords: collection(fields.get(5), lookup),
    subSteps: collection(fields.get(6), step)
  })
}

function deltas (count: number, gaps: readonly number[]): number[] {
  let id = 0
  return gaps.map((gap, index) => {
    id += gap
    if (gap < 0 || (index > 0 && gap === 0) || id >= count) throw new TypeError('Invalid partition gap')
    return id
  })
}

function bitset (count: number, words: readonly bigint[]): number[] {
  if (words.length !== Math.ceil(count / 64)) throw new TypeError('Invalid partition mask length')
  const ids = []
  for (const [index, word] of words.entries()) {
    // Signed Java longs carry all 64 bits, including the sign bit.
    let bits = BigInt.asUintN(64, word)
    for (let id = index * 64; bits; id++, bits >>= BigInt(1)) {
      if (id >= count) throw new TypeError('Invalid partition bit')
      if (bits & BigInt(1)) ids.push(id)
    }
  }
  return ids
}

function partitions (value: Field) {
  const fields = record(value, 171, 4)
  const partitionCount = integer(fields.get(0))
  if (partitionCount < 1 || partitionCount > defaultPofLimits.maxElements) throw new RangeError('Invalid partition count')
  const mode = primitive(fields.get(1))
  const gaps = fields.get(2)
  const words = fields.get(3)
  let ids: number[]
  if ((mode === 0 || mode === 3) && !gaps && !words) {
    ids = mode === 0 ? [] : Array.from({ length: partitionCount }, (_, i) => i)
  } else if (mode === 1 && gaps?.type === 'int[]' && !words) {
    ids = deltas(partitionCount, gaps.value)
  } else if (mode === 2 && words?.type === 'long[]' && !gaps) {
    ids = bitset(partitionCount, words.value)
  } else {
    throw new TypeError('Invalid partition representation')
  }
  return { partitionCount, partitions: Object.freeze(ids) }
}
