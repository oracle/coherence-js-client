/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { PofType } from './pof-context'
import { maxPropertyIndex } from './pof-limits'
import type { PofValue } from './pof'

type RecordNode = Extract<PofValue, { type: 'UserType' }>
type Entries = ReadonlyArray<readonly [string, unknown]>
type Retained = { schema: PortableSchema, levels: Map<number, RecordNode>, extraFields: number }

// Keep versions and unread wire nodes off application objects, including frozen instances.
const retained = new WeakMap<object, Retained>()

/** Received data version for a portable level (the leaf by default), or zero if absent. */
export function dataVersion (value: object, typeId?: number): number {
  const state = retained.get(value)
  return state?.levels.get(typeId ?? state.schema.leaf.typeId)?.version ?? 0
}

/** Rebuild a decoded portable instance while retaining every unread level and property. */
export function withChanges<T extends object> (value: T, changes: Partial<T>): T {
  const state = retained.get(value)
  if (!state) throw new TypeError('Expected a decoded portable instance')
  const fields = new Map<string, unknown>()
  for (const level of state.schema.levels.values()) {
    for (const { name } of level.properties) fields.set(name, Reflect.get(value, name))
  }
  for (const [name, change] of Object.entries(changes)) {
    if (!fields.has(name)) throw new TypeError('Unknown portable property ' + name)
    fields.set(name, change)
  }
  return instantiate(state, Array.from(fields)) as T
}

function instantiate (state: Retained, fields: Entries): object {
  const value = construct(state.schema.leaf, fields)
  if (Object.getPrototypeOf(value) !== state.schema.leaf.ctor.prototype) throw new TypeError('Unexpected portable instance')
  if (retained.has(value)) throw new Error('POF factory reused a portable instance')
  retained.set(value, state)
  return value
}

/** @internal Shared by flat registrations and the leaf of a portable hierarchy. */
export function construct (binding: PofType, entries: Entries): object {
  if (binding.create) {
    const value = binding.create(Object.freeze(Object.fromEntries(entries)))
    if (!value || Object.getPrototypeOf(value) !== binding.ctor.prototype) {
      throw new TypeError('POF factory returned an unexpected type')
    }
    return value
  }
  const value = new binding.ctor()
  for (const [name, field] of entries) {
    if (!Reflect.set(value, name, field)) throw new TypeError('Cannot set POF property ' + name)
  }
  return value
}

/** @internal Reject a flat writer or a different portable registration before it can drop data. */
export function checkPortableBinding (value: object, schema?: PortableSchema): void {
  const state = retained.get(value)
  if (state && state.schema !== schema) throw new TypeError('Incompatible portable registration')
}

/** @internal Java PortableTypeSerializer writes a nested record per class, indexed by type ID. */
export class PortableSchema {
  readonly levels: ReadonlyMap<number, PofType>

  constructor (readonly leaf: PofType, parent?: PortableSchema) {
    if (leaf.typeId > maxPropertyIndex || leaf.evolvable === false) {
      throw new TypeError('Invalid portable level ID or evolvable setting')
    }
    if (!parent && Object.getPrototypeOf(leaf.ctor.prototype) !== Object.prototype) {
      throw new TypeError('Register the portable base class first')
    }
    const levels = new Map(parent?.levels)
    const names = new Set(leaf.properties.map(field => field.name))
    for (const level of levels.values()) {
      if (level.properties.some(field => names.has(field.name))) {
        throw new TypeError('A portable property cannot shadow an inherited name')
      }
    }
    levels.set(leaf.typeId, leaf)
    this.levels = levels
  }

  // Bound copies of unread levels and suffixes even when the same instance is repeated.
  fieldCount (value: object): number {
    return this.levels.size + (retained.get(value)?.extraFields ?? 0)
  }

  write (value: object, encode: (level: PofType) => RecordNode['fields']): RecordNode {
    const levels = new Map(retained.get(value)?.levels)
    for (const [typeId, level] of this.levels) {
      const prior = levels.get(typeId)
      const version = Math.max(level.version, prior?.version ?? 0)
      const fields = encode(level)
      levels.set(typeId, { type: 'UserType', typeId, version, fields: prior ? fields.concat(prior.fields) : fields })
    }
    // Numeric wire order is independent of JavaScript prototype order.
    const fields = Array.from(levels).sort(([a], [b]) => a - b)
    return { type: 'UserType', typeId: this.leaf.typeId, version: 0, fields }
  }

  prepare (node: RecordNode, registry: ReadonlyMap<number, PofType>,
           read: (level: PofType, fields: Map<number, PofValue>) => () => Entries): () => object {
    if (node.version !== 0) throw new TypeError('Expected portable outer version zero')
    const levels = new Map<number, RecordNode>()
    for (const [id, item] of node.fields) {
      if (id < 1000 || item.type !== 'UserType' || item.typeId !== id) {
        throw new TypeError('Expected a portable level indexed by its type ID')
      }
      if (!this.levels.has(id) && registry.has(id)) throw new TypeError('Unexpected registered portable level')
      levels.set(id, item)
    }
    if (!levels.has(this.leaf.typeId)) throw new TypeError('Missing portable leaf')
    const readers: Array<() => Entries> = []
    for (const [id, level] of this.levels) {
      const item = levels.get(id)
      const fields = new Map(item?.fields)
      // A new intermediate class can be missing entirely in an older record.
      readers.push(read(level, fields))
      if (item) levels.set(id, { ...item, fields: Array.from(fields) })
    }
    let extraFields = 0
    for (const [id, item] of levels) extraFields += this.levels.has(id) ? item.fields.length : 1
    return () => instantiate({ schema: this, levels, extraFields }, readers.flatMap(create => create()))
  }
}
