/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { PofContext } from './pof-context'
import { GraphRecord } from './pof-values'
import { PofFrame } from './pof-frame'

export { dataVersion, withChanges } from './pof-hierarchy'
export { BigDecimal, DecimalBits } from './pof-decimal'
export type { UniformArrayType, UniformType } from './pof-tags'
export { Character, Character as Char, ObjectArray, SparseArray, UniformCollection, UniformMap } from './pof-values'
export { PofDate as Date, Time, TimeZone, Timestamp, YearMonthInterval, TimeInterval, DayTimeInterval } from './pof-temporal'
export { BigInteger, BooleanArray, CharArray, Int16, Octet, Float32, Float64, Compact, UserType, GraphRecord } from './pof-values'

/** Build an owned frame from data, including unbound application records. */
export function encode (value: unknown): PofFrame {
  return new PofFrame(records.serialize(value))
}

/** Read application records as indexed data, without using a session registry. */
export function decode (frame: PofFrame): unknown {
  if (!(frame instanceof PofFrame)) throw new TypeError('Expected a PofFrame')
  return records.deserialize(frame.toBuffer())
}

/**
 * Encode one application graph. Only use with a reference-enabled Java POF
 * context. Ordinary typed codecs and cache key registration remain separate.
 */
export function encodeGraph (root: GraphRecord): PofFrame {
  return new PofFrame(records.serializeGraph(root))
}

/** Restore aliases and cycles in a fresh, unbound graph for this frame. */
export function decodeGraph (frame: PofFrame): GraphRecord {
  if (!(frame instanceof PofFrame)) throw new TypeError('Expected a PofFrame')
  return records.deserializeGraph(frame.toBuffer())
}

const records = new PofContext([], true)
