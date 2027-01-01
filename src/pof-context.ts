/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { NumericResultPlan } from './aggregate-result'
import { pofReducerMaps, ReducerResultCheck } from './reducer-result'

import { BigDecimal, decimalBits, decimalResult } from './pof-decimal'
import { checkKeyBinding, checkPofKeyBytes, validatePofKey } from './key-identity'
import { defaultPofLimits, maxPropertyIndex, PofSerializer, PofValue } from './pof'
import { checkPortableBinding, construct, PortableSchema } from './pof-hierarchy'
import { isUniformType } from './pof-tags'
import { ControlKind, PofControls } from './pof-controls'
import type { util } from './util'
import { prepareQueryResult, prepareVector, vectorRecord } from './pof-vectors'
import { DayTimeInterval, PofDate, Time, TimeInterval, Timestamp, YearMonthInterval } from './pof-temporal'
import {
  BigInteger, BooleanArray, Character, CharArray, Compact, ExplicitValue, Float32, Float64,
  Int16, ObjectArray, Octet, SparseArray, UniformCollection, UniformMap, GraphRecord, UserType as RecordValue
} from './pof-values'
import { QueryRecord } from './query-record'
import type { aggregator } from './aggregators'
import { VectorValue } from './vectors'

export type { PofDecimal } from './pof-decimal'

const referenceTypes = [
  'BigInteger', 'Date', 'Time', 'Timestamp', 'boolean[]', 'byte[]', 'short[]', 'int[]',
  'long[]', 'float[]', 'double[]', 'char[]', 'Char', 'BigDecimal', 'Object[]', 'SparseArray',
  'YearMonthInterval', 'TimeInterval', 'DayTimeInterval', 'UniformCollection', 'UniformMap'
] as const

type ReferenceType = typeof referenceTypes[number]

function isReference (type: PofProperty['type']): type is ReferenceType {
  return referenceTypes.includes(type as ReferenceType)
}

/** Indexed PortableObject property. A numeric type is the ID of a nested registered object. */
export interface PofProperty {
  readonly index: number
  readonly name: string
  readonly type: 'String' | 'Integer' | 'Long' | 'Boolean' | ReferenceType | number
  /** Use Java writeObject for a nullable value, preserving its explicit type even for zero. */
  readonly boxed?: boolean
}

/** Session-local binding. Use a factory for immutable classes or a no-argument constructor. */
export interface PofType {
  readonly typeId: number
  readonly version: number
  readonly ctor: new (...args: any[]) => object
  readonly create?: (fields: Readonly<Record<string, unknown>>) => object
  /** Use Java PortableTypeSerializer. Register each base first with its own indexed properties. */
  readonly portable?: boolean
  /** Accept append-only schema changes and preserve newer fields on the returned instance. */
  readonly evolvable?: boolean
  /** The Java class implements com.tangosol.util.Versionable for versioned processors. */
  readonly versionable?: boolean
  readonly properties: readonly PofProperty[]
}

type UserType = Extract<PofValue, { type: 'UserType' }>
type ReadPlan = { graph?: Map<UserType, GraphRecord>, hasFuture: boolean, resultKeys?: Map<PofValue, Uint8Array>,
  reducers?: ReducerResultCheck, reducerMaps?: ReturnType<typeof pofReducerMaps>, checkKeys?: Array<() => void> }
type Container = VectorValue | unknown[] | Map<unknown, unknown> | RecordValue | ObjectArray | SparseArray | UniformCollection | UniformMap
type GraphBudget = { graph?: Map<GraphRecord, UserType>, ancestors: Set<object>, remaining: number }
type FutureData = { binding: PofType, version: number, fields: UserType['fields'] }

// Keep the original data version and unknown wire nodes private, including on frozen
// objects. A second session writing the same instance must not discard its remainder.
const futureData = new WeakMap<object, FutureData>()

function compatible (a: PofType, b: PofType): boolean {
  if (a === b) return true
  return a.typeId === b.typeId && a.version === b.version && !!b.evolvable &&
    a.properties.length === b.properties.length && a.properties.every((field, i) => {
      const other = b.properties[i]
      return field.index === other.index && field.name === other.name && field.type === other.type && field.boxed === other.boxed
    })
}

const reservedTypes = new Set<PofType['ctor']>([
  Object, Array, Map, Int16Array, Int32Array, BigInt64Array, Float32Array, Float64Array, Uint8Array, Buffer
])

function validIndex (n: number): boolean {
  return Number.isInteger(n) && n >= 0 && n <= 0x7fffffff
}

function scalar (value: unknown): PofValue {
  if (value === null) return { type: 'null' }
  switch (typeof value) {
    case 'string': return { type: 'String', value }
    case 'boolean': return { type: 'Boolean', value }
    case 'bigint': return { type: 'Long', value }
    case 'number':
      if (Number.isInteger(value) && !Object.is(value, -0)) {
        if (value < -2147483648 || value > 2147483647) {
          throw new RangeError('Use bigint for POF Long values outside the Integer range')
        }
        return { type: 'Integer', value }
      }
      return { type: 'Double', value }
    default: throw new TypeError('Unsupported or unregistered POF value')
  }
}

function referenceValue (value: object, budget: GraphBudget): PofValue | undefined {
  if (value instanceof BigDecimal) {
    const type = `Decimal${value.bits}` as const
    return { type, unscaled: value.unscaled, scale: value.scale }
  }
  if (value instanceof Character || value instanceof BigInteger ||
      value instanceof PofDate || value instanceof Time || value instanceof Timestamp ||
      value instanceof YearMonthInterval || value instanceof TimeInterval || value instanceof DayTimeInterval) {
    return value
  }
  if (value instanceof Uint8Array && !Buffer.isBuffer(value)) return { type: 'byte[]', value }
  if (value instanceof BooleanArray || value instanceof CharArray) {
    consume(budget, value.value.length)
    return value
  }
  if (value instanceof Int16Array || value instanceof Int32Array || value instanceof BigInt64Array ||
      value instanceof Float32Array || value instanceof Float64Array) {
    consume(budget, value.length)
    return numericArray(value)
  }
  return undefined
}

function numericArray (value: Int16Array | Int32Array | BigInt64Array | Float32Array | Float64Array): PofValue {
  if (value instanceof Int16Array) return { type: 'short[]', value: Array.from(value) }
  if (value instanceof Int32Array) return { type: 'int[]', value: Array.from(value) }
  if (value instanceof BigInt64Array) return { type: 'long[]', value: Array.from(value) }
  if (value instanceof Float32Array) return { type: 'float[]', value }
  return { type: 'double[]', value }
}

function consume (budget: GraphBudget, n: number): void {
  budget.remaining -= n
  if (budget.remaining < 0) throw new RangeError('Excessive POF element count')
}

function propertyType (node: PofValue): string {
  return 'unscaled' in node ? 'BigDecimal' : node.type
}

// The first indexed write is explicit even if its index is nonzero. Later
// primitive writes omit defaults and compact small numbers and true.
function property (field: PofProperty, value: unknown, first: boolean,
                   encode: (value: unknown) => PofValue): PofValue | undefined {
  if (value === null) {
    if (field.boxed) return { type: 'null' }
    if (field.type === 'String' || isReference(field.type)) return first ? { type: 'null' } : undefined
    throw new TypeError('Expected POF ' + field.type + ' for ' + field.name)
  }
  const node = encode(value)
  if (propertyType(node) !== field.type) throw new TypeError('Expected POF ' + field.type + ' for ' + field.name)
  if (first || field.boxed) return node
  return compactProperty(value, node)
}

function compactProperty (value: unknown, node: PofValue): PofValue | undefined {
  if (value === false || value === 0 || value === BigInt(0)) return undefined
  if (value === true) return { type: 'Compact', value }
  if ((typeof value === 'number' || typeof value === 'bigint') && value >= -1 && value <= 22) {
    return { type: 'Compact', value: Number(value) }
  }
  return node
}

const fieldDefaults = { Boolean: false, Integer: 0, Long: BigInt(0), String: null }

function readProperty (field: PofProperty, node?: PofValue): unknown {
  if (field.boxed && (!node || node.type === 'null')) return null
  if (!node) return typeof field.type === 'number' || isReference(field.type) ? null : fieldDefaults[field.type]
  if (node.type === field.type && 'value' in node) return node.value
  if (node.type === 'null' && field.type === 'String') return null
  if (node.type === 'Compact') return readCompact(field, node.value)
  throw new TypeError('Unexpected POF type for ' + field.name)
}

function readCompact (field: PofProperty, value: unknown): unknown {
  if (field.type === 'Boolean' && typeof value === 'boolean') return value
  if (field.type === 'String' && value === '') return value
  if (typeof value === 'number' && Number.isInteger(value)) {
    if (field.type === 'Integer') return value
    if (field.type === 'Long') return BigInt(value)
  }
  throw new TypeError('Unexpected compact POF value for ' + field.name)
}

/** @internal Converts between application objects and the bounded native wire codec. */
export class PofContext implements util.Serializer {
  readonly format = 'pof'
  readonly types: readonly PofType[]
  private readonly codec = new PofSerializer()
  private readonly byId = new Map<number, PofType>()
  private readonly portable = new Map<object, PortableSchema>()
  private readonly byPrototype = new Map<object, PofType>()

  constructor (types: readonly PofType[] = [], private readonly unbound = false) {
    if (!Array.isArray(types)) throw new TypeError('Expected an array of POF types')
    for (const binding of types) {
      this.register(binding)
    }
    this.types = Object.freeze(Array.from(this.byId.values()))
    for (const binding of this.types) {
      for (const field of binding.properties) {
        if (typeof field.type === 'number' && !this.byId.has(field.type)) {
          throw new TypeError('Unregistered nested POF type ID ' + field.type)
        }
      }
    }
  }

  private register ({ typeId, version, ctor, properties, create, evolvable, versionable, portable }: PofType): void {
    if (!validIndex(typeId) || typeId < 1000 || !validIndex(version) || typeof ctor !== 'function' || !ctor.prototype ||
        reservedTypes.has(ctor) || ctor.prototype instanceof VectorValue || ctor.prototype instanceof ExplicitValue ||
        !Array.isArray(properties) || (create !== undefined && typeof create !== 'function') ||
        [evolvable, versionable, portable].some(option => option !== undefined && typeof option !== 'boolean')) {
      throw new TypeError('Invalid POF registration')
    }
    if (this.byId.has(typeId) || this.byPrototype.has(ctor.prototype)) {
      throw new TypeError('Duplicate POF type ID or constructor')
    }
    const indexes = new Set<number>()
    const names = new Set<string>()
    const fields = Array.from(properties, field => {
      if (!field) throw new TypeError('Invalid POF property')
      const { index: id, name, type, boxed } = field
      if (!validIndex(id) || id > maxPropertyIndex || indexes.has(id) || typeof name !== 'string' || !name || names.has(name) ||
          ['__proto__', 'prototype', 'constructor'].includes(name) ||
          (boxed !== undefined && (typeof boxed !== 'boolean' || (boxed && typeof type === 'number'))) ||
          (typeof type !== 'number' && !isReference(type) && !['String', 'Integer', 'Long', 'Boolean'].includes(type))) {
        throw new TypeError('Invalid or duplicate POF property')
      }
      indexes.add(id)
      names.add(name)
      return Object.freeze({ index: id, name, type, ...(boxed && { boxed }) })
    }).sort((a, b) => a.index - b.index)
    const binding = Object.freeze({ typeId, version, ctor, properties: Object.freeze(fields),
      ...(create && { create }), ...(evolvable !== undefined && { evolvable }),
      ...(versionable !== undefined && { versionable }), ...(portable && { portable }) })
    if (portable) {
      const base = this.portable.get(Object.getPrototypeOf(ctor.prototype))
      this.portable.set(ctor.prototype, new PortableSchema(binding, base))
    }
    this.byId.set(typeId, binding)
    this.byPrototype.set(ctor.prototype, binding)
  }

  serialize (value: unknown): Buffer {
    return this.codec.serialize(this.data(value, { ancestors: new Set(), remaining: defaultPofLimits.maxElements }))
  }

  serializeGraph (value: GraphRecord): Buffer {
    if (!this.unbound || !(value instanceof GraphRecord)) throw new TypeError('Expected a GraphRecord')
    return this.codec.serializeGraph(this.graphNode(value, {
      ancestors: new Set(), remaining: defaultPofLimits.maxElements, graph: new Map()
    }))
  }

  deserializeGraph (bytes: Uint8Array): GraphRecord {
    if (!this.unbound) throw new TypeError('Reference graphs require an unbound reader')
    const plan: ReadPlan = { hasFuture: false, graph: new Map() }
    return this.prepareValue(this.codec.deserializeGraph(bytes), plan, false)() as GraphRecord
  }

  private graphNode (value: GraphRecord, budget: GraphBudget): UserType {
    const graph = budget.graph!
    const known = graph.get(value)
    if (known) return known
    if (budget.ancestors.size > defaultPofLimits.maxDepth) throw new RangeError('POF nesting limit exceeded')
    consume(budget, value.fields.length)
    const node: UserType = { type: 'UserType', typeId: value.typeId, version: value.version, fields: [] }
    graph.set(value, node)
    budget.ancestors.add(value)
    // Validate a snapshot of mutable fields before descending into children.
    const snapshot = new RecordValue(value.typeId, value.version, value.fields)
    node.fields = snapshot.fields.map(([i, child]) => [i, this.data(child, budget)])
    budget.ancestors.delete(value)
    return node
  }

  serializeControl (kind: ControlKind, value: unknown): Buffer {
    const budget: GraphBudget = { ancestors: new Set(), remaining: defaultPofLimits.maxElements }
    const controls = new PofControls(item => this.data(item, budget), item => {
      const node = this.data(item, budget)
      if (node.type !== 'UserType' || !this.byId.get(node.typeId)?.versionable) {
        throw new TypeError('Expected a registered POF Versionable value')
      }
      return node
    }, key => {
      validatePofKey(key)
      const node = this.data(key, budget)
      if (node.type === 'UserType') checkKeyBinding(this, key, this.codec.serialize(node))
      return node
    })
    return this.codec.serialize(controls.encode(kind, value))
  }

  private data (value: unknown, budget: GraphBudget): PofValue {
    if (value === null || typeof value !== 'object') return scalar(value)
    if (budget.graph && value instanceof GraphRecord) return this.graphNode(value, budget)
    if (value instanceof Uint8Array) return { type: Buffer.isBuffer(value) ? 'Binary' : 'byte[]', value }
    if (value instanceof Int16 || value instanceof Float32 || value instanceof Float64 ||
        value instanceof Octet || value instanceof Compact) return value
    // An explicit application binding takes precedence over a collection superclass.
    if (this.byPrototype.has(Object.getPrototypeOf(value))) return this.record(value, budget)
    const reference = referenceValue(value, budget)
    if (reference) return reference
    if (value instanceof UniformMap || value instanceof UniformCollection || value instanceof ObjectArray ||
        value instanceof SparseArray || value instanceof VectorValue ||
        Array.isArray(value) || value instanceof Map || (this.unbound && value instanceof RecordValue)) {
      return this.container(value, budget)
    }
    throw new TypeError('Unregistered POF type')
  }

  private container (value: Container, budget: GraphBudget): PofValue {
    if (budget.ancestors.has(value)) throw new TypeError('Cyclic POF object graph')
    if (budget.ancestors.size > defaultPofLimits.maxDepth) throw new RangeError('POF nesting limit exceeded')
    budget.ancestors.add(value)
    const encode = (item: unknown) => this.data(item, budget)
    try {
      if (value instanceof VectorValue) return vectorRecord(value, encode, budget)
      if (value instanceof UniformMap) {
        consume(budget, value.entries.length * 2)
        return { type: 'UniformMap', keyType: value.keyType, valueType: value.valueType,
          value: value.entries.map(([key, item]) => [encode(key), encode(item)]) }
      }
      if (value instanceof UniformCollection) {
        consume(budget, value.values.length)
        return { type: 'UniformCollection', elementType: value.elementType, value: value.values.map(encode) }
      }
      if (value instanceof ObjectArray) {
        consume(budget, value.values.length)
        return { type: 'Object[]', elementType: value.elementType, value: value.values.map(encode) }
      }
      if (value instanceof SparseArray) {
        consume(budget, value.length)
        return { type: 'SparseArray', size: value.length, elementType: value.elementType,
          fields: value.entries.map(([i, item]) => [i, encode(item)]) }
      }
      if (value instanceof RecordValue) {
        if (budget.graph) throw new TypeError('Use GraphRecord for every application record in a graph')
        consume(budget, value.fields.length)
        return { type: 'UserType', typeId: value.typeId, version: value.version,
          fields: value.fields.map(([index, field]) => [index, encode(field)]) }
      }
      if (value instanceof Map) {
        consume(budget, value.size * 2)
        const entries = Array.from(value, ([k, v]): [PofValue, PofValue] => [encode(k), encode(v)])
        this.checkMapKeys(entries)
        return { type: 'Map', value: entries }
      }
      consume(budget, value.length)
      return { type: 'List', value: Array.from(value, encode) }
    } finally {
      budget.ancestors.delete(value)
    }
  }

  private checkMapKeys (entries: [PofValue, PofValue][]): void {
    const seen = new Set<string>()
    let remaining = defaultPofLimits.maxBytes
    for (const [key] of entries) {
      if (key.type !== 'null' && !isUniformType(key.type)) {
        throw new TypeError('Expected scalar POF map key')
      }
      const bytes = this.codec.serializeRaw(key)
      remaining -= bytes.length
      if (remaining < 0) throw new RangeError('POF byte limit exceeded')
      const id = bytes.toString('base64')
      if (seen.has(id)) throw new TypeError('Duplicate POF map key')
      seen.add(id)
    }
  }

  private record (value: object, budget: GraphBudget, expected?: number): UserType {
    const prototype = Object.getPrototypeOf(value)
    const binding = this.byPrototype.get(prototype)
    if (!binding) throw new TypeError('Unregistered POF type')
    if (expected !== undefined && expected !== binding.typeId) throw new TypeError('Expected nested POF type ' + expected)
    if (budget.ancestors.has(value)) throw new TypeError('Cyclic POF object graph')
    if (budget.ancestors.size > defaultPofLimits.maxDepth) throw new RangeError('POF nesting limit exceeded')
    const schema = this.portable.get(prototype)
    checkPortableBinding(value, schema)
    const future = futureData.get(value)
    if (future && (schema || !compatible(future.binding, binding))) throw new TypeError('Incompatible POF future data binding')
    budget.ancestors.add(value)
    try {
      const encode = (level: PofType) => this.recordFields(value, level, budget)
      if (schema) {
        consume(budget, schema.fieldCount(value))
        return schema.write(value, encode)
      }
      const fields = encode(binding)
      if (future) consume(budget, future.fields.length)
      return {
        type: 'UserType', typeId: binding.typeId, version: future?.version ?? binding.version,
        fields: future ? fields.concat(future.fields) : fields
      }
    } finally {
      budget.ancestors.delete(value)
    }
  }

  private recordFields (value: object, binding: PofType, budget: GraphBudget): UserType['fields'] {
    consume(budget, binding.properties.length)
    const fields: UserType['fields'] = []
    const encode = (value: unknown) => this.data(value, budget)
    for (const field of binding.properties) {
      const item = Reflect.get(value, field.name)
      const node = typeof field.type === 'number'
        ? this.nested(item, field.type, budget)
        : property(field, item, fields.length === 0, encode)
      if (node) fields.push([field.index, node])
    }
    return fields
  }

  private nested (item: unknown, type: number, budget: GraphBudget): PofValue {
    // Java writeObject registers a reference even for null at a later index.
    if (item === null) return { type: 'null' }
    if (typeof item !== 'object') throw new TypeError('Expected nested POF type ' + type)
    return this.record(item, budget, type)
  }

  deserialize (bytes: Uint8Array): unknown {
    return this.decode(bytes, false)
  }

  /** Control results can include ordered projections outside the application type registry. */
  deserializeResult (bytes: Uint8Array, numeric?: NumericResultPlan, reducers?: ReducerResultCheck,
                     validate?: (node: PofValue) => void): unknown {
    return this.decode(bytes, true, numeric, reducers, validate)
  }

  /** A request expecting a plan must never invoke a registered application factory. */
  deserializeQueryRecord (bytes: Uint8Array, mode: aggregator.RecordType): QueryRecord {
    return QueryRecord.decode(this.codec.deserialize(bytes), mode)
  }

  private decode (bytes: Uint8Array, result: boolean, numeric?: NumericResultPlan, reducers?: ReducerResultCheck,
                  validate?: (node: PofValue) => void): unknown {
    // v0 uses an empty byte sequence for absent event values. A POF null is framed.
    if (bytes.length === 0) {
      numeric?.validate({ type: 'null' })
      if (reducers) throw new TypeError('Missing POF aggregation result')
      validate?.({ type: 'null' })
      return null
    }
    const plan: ReadPlan = { hasFuture: false, resultKeys: result ? new Map() : undefined, reducers }
    const node = this.codec.deserialize(bytes, undefined, plan.resultKeys)
    numeric?.validate(node)
    validate?.(node)
    if (reducers) plan.reducerMaps = pofReducerMaps(node, reducers.plan)
    if (result && node.type === 'UserType' && node.typeId === 260) return QueryRecord.decode(node)
    // Validate the complete response before invoking any application factories.
    const create = this.prepareValue(node, plan, result)
    if (plan.hasFuture && !this.codec.serialize(node).equals(bytes)) {
      throw new Error('Cannot reproduce POF future data exactly')
    }
    // All reported keys must be admissible before constructing result values.
    plan.checkKeys?.forEach(check => check())
    const value = create()
    return numeric ? numeric.convert(value) : value
  }

  private prepareValue (node: PofValue, plan: ReadPlan, result: boolean): () => unknown {
    if (result) {
      const compound = this.prepareResult(node, plan)
      if (compound) return compound
    }
    switch (node.type) {
      case 'null': return () => null
      case 'Short': return () => new Int16(node.value)
      case 'Float': return () => new Float32(node.value)
      case 'Octet': return () => new Octet(node.value)
      case 'Compact': return () => new Compact(node.value)
      case 'Double':
        // A plain integral number would be re-encoded as Integer or rejected.
        if (Number.isInteger(node.value) && !Object.is(node.value, -0)) return () => new Float64(node.value)
        return () => node.value
      case 'BigInteger': return () => new BigInteger(node.value)
      case 'Char': return () => new Character(node.value)
      case 'Decimal32': case 'Decimal64': case 'Decimal128':
        return () => new BigDecimal(node.unscaled, node.scale, decimalBits[node.type])
      case 'YearMonthInterval': case 'TimeInterval': case 'DayTimeInterval':
      case 'Date': case 'Time': case 'Timestamp': return () => node
      case 'boolean[]': return () => new BooleanArray(node.value)
      case 'char[]': return () => new CharArray(node.value)
      case 'short[]': return () => Int16Array.from(node.value)
      case 'int[]': return () => Int32Array.from(node.value)
      case 'long[]': return () => BigInt64Array.from(node.value)
      case 'float[]': case 'double[]': return () => node.value
      case 'UniformMap': {
        const entries = node.value.map(([key, value]) =>
          [this.prepareValue(key, plan, false), this.prepareValue(value, plan, false)] as const)
        return () => new UniformMap(node.keyType, entries.map(([key, value]) => [key(), value()] as const), node.valueType)
      }
      case 'UniformCollection': {
        const values = node.value.map(item => this.prepareValue(item, plan, false))
        return () => new UniformCollection(node.elementType, values.map(create => create()))
      }
      case 'SparseArray': {
        const fields = node.fields.map(([i, item]) => [i, this.prepareValue(item, plan, false)] as const)
        return () => new SparseArray(node.size, fields.map(([i, create]) => [i, create()] as const), node.elementType)
      }
      case 'Object[]': case 'List': case 'Map':
        return this.prepareCollection(node, item => this.prepareValue(item, plan, false))
      case 'Integer': case 'Long': case 'String': case 'Boolean':
      case 'Binary': return () => node.value
      case 'byte[]': return () => Uint8Array.from(node.value)
      case 'UserType': {
        const prepare = (item: PofValue) => this.prepareValue(item, plan, false)
        if (plan.graph) {
          const known = plan.graph.get(node)
          if (known) return () => known
          const record = new GraphRecord(node.typeId, node.version)
          plan.graph.set(node, record)
          for (const [index, item] of node.fields) record.fields.push([index, prepare(item)()])
          return () => record
        }
        if (this.unbound && node.typeId >= 1000) {
          const fields = node.fields.map(([index, item]) => [index, prepare(item)] as const)
          return () => new RecordValue(node.typeId, node.version, fields.map(([index, create]) => [index, create()]))
        }
        if (result && node.typeId === 936) {
          return prepareQueryResult(node, prepare, (field, key) => {
            const bytes = plan.resultKeys?.get(field)
            if (!bytes) throw new TypeError('Missing POF query key bytes')
            checkPofKeyBytes(this, key, bytes, true)
          })
        }
        return prepareVector(node, prepare) ?? this.prepare(node, plan)
      }
      default: throw new TypeError('Unsupported POF application type ' + node.type)
    }
  }

  private prepareCollection (node: Extract<PofValue, { type: 'Map' | 'Object[]' | 'List' }>,
                             prepare: (item: PofValue) => () => unknown, result = false): () => unknown {
    if (node.type !== 'Map') {
      const elements = node.value.map(prepare)
      const createArray = () => elements.map(create => create())
      return !result && node.type === 'Object[]' ? () => new ObjectArray(createArray(), node.elementType) : createArray
    }
    if (!result) this.checkMapKeys(node.value)
    const entries = node.value.map(([key, value]) => {
      // Native Map canonicalizes -0 to +0, which would be written back as Integer zero.
      const createKey = key.type === 'Double' && Object.is(key.value, -0) ? () => new Float64(-0) : prepare(key)
      return [createKey, prepare(value)] as const
    })
    return () => {
      const map = new Map()
      for (const [key, value] of entries) {
        const k = key()
        if (map.has(k)) throw new Error('Duplicate POF result key')
        map.set(k, value())
      }
      return map
    }
  }

  private prepareResult (node: PofValue, plan: ReadPlan): (() => unknown) | undefined {
    const prepare = (item: PofValue) => this.prepareValue(item, plan, true)
    switch (node.type) {
      case 'Decimal32': case 'Decimal64': case 'Decimal128':
        return () => decimalResult(node.unscaled, node.scale)
      case 'Object[]':
        if (node.elementType !== undefined) return undefined
        return this.prepareCollection(node, prepare, true)
      case 'List': return this.prepareCollection(node, prepare, true)
      case 'Map': return plan.reducerMaps?.has(node)
        ? this.prepareReducer(node, plan) : this.prepareCollection(node, prepare, true)
      case 'UserType':
        // NullImplementation.getSet() and getMap() have no indexed properties.
        if (node.typeId === 11 || node.typeId === 17) {
          if (node.version || node.fields.length) throw new Error('Invalid POF empty result')
          return node.typeId === 11 ? () => [] : () => new Map()
        }
    }
    return undefined
  }

  private prepareReducer (node: Extract<PofValue, { type: 'Map' }>, plan: ReadPlan): () => unknown {
    const check = plan.reducers!
    const seen = plan.reducerMaps!.get(node)!
    const entries = node.value.map(([key, value]) => {
      const raw = plan.resultKeys?.get(key)
      if (!raw) throw new TypeError('Missing POF reducer key bytes')
      const bytes = Buffer.concat([Buffer.of(21), raw])
      const id = check.space.wireIdentity(bytes)
      if (seen.has(id)) throw new TypeError('Duplicate reducer result key')
      if (check.expected && !check.expected.has(id)) throw new TypeError('Unexpected reducer result key')
      seen.add(id)
      const createKey = key.type === 'Double' && Object.is(key.value, -0)
        ? () => new Float64(-0) : this.prepareValue(key, plan, false)
      return { bytes, key: createKey, value: this.prepareValue(value, plan, true) }
    })
    const keys: unknown[] = []
    plan.checkKeys ??= []
    plan.checkKeys.push(() => {
      for (const entry of entries) {
        const key = entry.key()
        check.space.fromBytes(entry.bytes, key)
        keys.push(key)
      }
      if (new Set(keys).size !== keys.length) throw new TypeError('Duplicate decoded POF reducer key')
    })
    return () => new Map(entries.map((entry, i) => [keys[i], entry.value()]))
  }

  private prepare (node: UserType, plan: ReadPlan): () => object {
    const binding = this.byId.get(node.typeId)
    if (!binding) throw new TypeError('Unregistered POF type ID ' + node.typeId)
    const schema = this.portable.get(binding.ctor.prototype)
    if (schema) {
      plan.hasFuture = true
      return schema.prepare(node, this.byId, (level, fields) => this.prepareFields(level, fields, plan))
    }
    if (!binding.evolvable && node.version !== binding.version) {
      throw new Error('Unsupported POF data version ' + node.version)
    }
    const fields = new Map(node.fields)
    const read = this.prepareFields(binding, fields, plan)
    const newer = node.version > binding.version
    if (!newer && fields.size) throw new Error('Unknown POF property ' + fields.keys().next().value)
    if (newer) plan.hasFuture = true
    return () => {
      const result = construct(binding, read())
      if (futureData.has(result)) throw new Error('POF factory reused an object with future data')
      if (newer) futureData.set(result, { binding, version: node.version, fields: Array.from(fields) })
      return result
    }
  }

  // Consume known indexes and leave only the unread suffix for this type.
  private prepareFields (binding: PofType, fields: Map<number, PofValue>, plan: ReadPlan) {
    const values = binding.properties.map(field => {
      const item = fields.get(field.index)
      fields.delete(field.index)
      return this.prepareField(field, item, plan)
    })
    const last = binding.properties.at(-1)?.index ?? -1
    for (const index of fields.keys()) {
      if (index <= last) throw new Error('Unknown POF property ' + index)
    }
    return () => binding.properties.map((field, i) => [field.name, values[i]()] as const)
  }

  private prepareField (field: PofProperty, item: PofValue | undefined, plan: ReadPlan): () => unknown {
    if (isReference(field.type)) {
      if (!item || item.type === 'null') return () => null
      if (propertyType(item) !== field.type) throw new TypeError('Unexpected POF type for ' + field.name)
      return this.prepareValue(item, plan, false)
    }
    if (typeof field.type !== 'number') {
      const decoded = readProperty(field, item)
      return () => decoded
    }
    if (!item || item.type === 'null') return () => null
    if (item.type !== 'UserType' || item.typeId !== field.type) throw new TypeError('Expected nested POF type ' + field.type)
    return this.prepare(item, plan)
  }
}
