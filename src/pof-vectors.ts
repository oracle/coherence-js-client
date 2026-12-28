/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { defaultPofLimits, PofValue } from './pof'
import { BitVector, ByteVector, DocumentChunk, FloatVector, QueryResult, VectorValue } from './vectors'

type RecordNode = Extract<PofValue, { type: 'UserType' }>
type Prepare = (node: PofValue) => () => unknown

function vector (typeId: number, array: PofValue): RecordNode {
  return { type: 'UserType', typeId, version: 0, fields: [[0, array]] }
}

function floatRecord (value: FloatVector): RecordNode {
  const { array } = value
  if (!(array instanceof Float32Array) || !array.length || array.length >= defaultPofLimits.maxElements) {
    throw new RangeError('Invalid POF float vector length')
  }
  const bytes = Buffer.alloc(array.byteLength)
  for (const [i, x] of array.entries()) {
    if (!Number.isFinite(x)) throw new RangeError('Invalid FloatVector component')
    bytes.writeFloatBE(x, i * 4)
  }
  return vector(935, { type: 'RawArray', width: 4, value: bytes })
}

function bitRecord (value: BitVector): RecordNode {
  // BitSet.valueOf expects little-endian bytes. POF stores big-endian longs.
  const { bits } = new BitVector(value.bits)
  const bytes = Buffer.alloc(Math.ceil(bits.length / 8) * 8)
  bytes.set(bits)
  return vector(930, { type: 'RawArray', width: 8, value: bytes.swap64() })
}

export function vectorRecord (value: VectorValue, encode: (value: unknown) => PofValue,
                              budget: { remaining: number }): RecordNode {
  // Charge raw payloads before allocating temporary buffers, including when a
  // filter or document references the same large vector multiple times.
  if (value instanceof FloatVector || value instanceof ByteVector) budget.remaining -= 1 + value.array.length
  if (value instanceof BitVector) budget.remaining -= 1 + Math.ceil(value.bits.length / 8)
  if (value instanceof DocumentChunk) budget.remaining -= 3 + 2 * Object.keys(value.metadata).length
  if (budget.remaining < 0) throw new RangeError('Excessive POF vector element count')
  switch (Object.getPrototypeOf(value)) {
    case FloatVector.prototype: return floatRecord(value as FloatVector)
    case BitVector.prototype: return bitRecord(value as BitVector)
    case ByteVector.prototype: {
      const { array } = value as ByteVector
      if (!(array instanceof Int8Array) || !array.length || array.length >= defaultPofLimits.maxElements) {
        throw new RangeError('Invalid POF byte vector length')
      }
      return vector(932, { type: 'byte[]', value: new Uint8Array(array.buffer, array.byteOffset, array.length) })
    }
    case DocumentChunk.prototype: {
      const doc = value as DocumentChunk
      const entries = Object.entries(doc.metadata)
      const fields: RecordNode['fields'] = [
        [0, encode(doc.vector)], [1, { type: 'String', value: doc.text }],
        [2, { type: 'Map', value: entries.map(([key, item]) => [{ type: 'String', value: key }, encode(item)]) }]
      ]
      return { type: 'UserType', typeId: 951, version: 0, fields }
    }
    default: throw new TypeError('Unsupported POF vector')
  }
}

function readFloat (node: PofValue): FloatVector {
  if (node.type !== 'RawArray' || node.width !== 4) throw new TypeError('Invalid POF float array')
  const bytes = Buffer.from(node.value.buffer, node.value.byteOffset, node.value.byteLength)
  const components = new Float32Array(bytes.length / 4)
  for (let i = 0; i < components.length; i++) components[i] = bytes.readFloatBE(i * 4)
  return new FloatVector(components)
}

function readVector (record: RecordNode): VectorValue {
  const { fields, typeId } = record
  if (record.version || fields.length !== 1 || fields[0][0] !== 0) throw new TypeError('Invalid POF vector')
  const array = fields[0][1]
  if (typeId === 935) return readFloat(array)
  if (typeId === 932 && array.type === 'byte[]') return new ByteVector(array.value)
  if (typeId === 930 && array.type === 'RawArray' && array.width === 8) return new BitVector(Buffer.from(array.value).swap64())
  throw new TypeError('Invalid POF vector array')
}

function document (node: RecordNode, prepare: Prepare): () => DocumentChunk {
  const fields = new Map(node.fields)
  const embedding = fields.get(0)
  const text = fields.get(1)
  const metadata = fields.get(2)
  if (node.version || fields.size !== 3 || !embedding || text?.type !== 'String' || metadata?.type !== 'Map') {
    throw new TypeError('Invalid POF document layout')
  }
  if (embedding.type !== 'null' && !(embedding.type === 'UserType' && embedding.typeId === 935)) {
    throw new TypeError('Expected a FloatVector in DocumentChunk')
  }
  const value = embedding.type === 'null' ? null : readVector(embedding) as FloatVector
  const keys = new Set<string>()
  const entries = metadata.value.map(([key, item]) => {
    if (key.type !== 'String' || keys.has(key.value)) throw new TypeError('Invalid POF metadata key')
    keys.add(key.value)
    return [key.value, prepare(item)] as const
  })
  return () => new DocumentChunk(text.value, Object.fromEntries(entries.map(([k, create]) => [k, create()])), value)
}

export function prepareVector (node: RecordNode, prepare: Prepare): (() => VectorValue) | undefined {
  if (node.typeId === 951) return document(node, prepare)
  if (![930, 932, 935].includes(node.typeId)) return undefined
  const result = readVector(node)
  return () => result
}

function distance (node?: PofValue): number {
  if (!node) return 0
  if (node.type === 'Double' && Number.isFinite(node.value)) return node.value
  if (node.type === 'Compact' && typeof node.value === 'number' && Number.isInteger(node.value)) return node.value
  throw new TypeError('Invalid POF query distance')
}

export function prepareQueryResult (node: RecordNode, prepare: Prepare,
                                    check: (field: PofValue, key: unknown) => void): () => QueryResult<unknown, unknown> {
  const fields = new Map(node.fields)
  const key = fields.get(0)
  const value = fields.get(2)
  if (node.version || !key || !value || fields.size !== (fields.has(1) ? 3 : 2)) {
    throw new TypeError('Invalid POF query result')
  }
  if (key.type === 'null' || (key.type === 'UserType' && key.typeId < 1000)) throw new TypeError('Invalid POF query key')
  const score = distance(fields.get(1))
  const createKey = prepare(key)
  const createValue = prepare(value)
  return () => {
    const decoded = createKey()
    check(key, decoded)
    return new QueryResult(score, decoded, createValue())
  }
}
