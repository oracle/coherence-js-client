/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { PofSerializer, PofValue } from './pof'
import type { util } from './util'

/** Scalar fields written by a Java PortableObject, in ascending property index order. */
export interface PofProperty {
  readonly index: number
  readonly name: string
  readonly type: 'String' | 'Integer' | 'Long' | 'Boolean'
}

/** Session-local binding. The constructor must support construction without arguments. */
export interface PofType {
  readonly typeId: number
  readonly version: number
  readonly ctor: new () => object
  readonly properties: readonly PofProperty[]
}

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

// Java writes sparse properties, omitting defaults and compressing small scalar values.
// Root keys and values retain their explicit tags even when they are zero or empty.
function property (field: PofProperty, value: unknown): PofValue | undefined {
  if (value === null && field.type === 'String') return undefined
  const node = scalar(value)
  if (node.type !== field.type) throw new TypeError('Expected POF ' + field.type + ' for ' + field.name)
  if (value === false || value === 0 || value === BigInt(0)) return undefined
  if (value === true || value === '') return { type: 'Compact', value }
  if ((typeof value === 'number' || typeof value === 'bigint') && value >= -1 && value <= 22) {
    return { type: 'Compact', value: Number(value) }
  }
  return node
}

const fieldDefaults = { Boolean: false, Integer: 0, Long: BigInt(0), String: null }

function readProperty (field: PofProperty, node?: PofValue): unknown {
  if (!node) return fieldDefaults[field.type]
  if (node.type === field.type) return node.value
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
  private readonly byPrototype = new Map<object, PofType>()

  constructor (types: readonly PofType[] = []) {
    if (!Array.isArray(types)) throw new TypeError('Expected an array of POF types')
    for (const binding of types) {
      this.register(binding)
    }
    this.types = Object.freeze(Array.from(this.byId.values()))
  }

  private register ({ typeId, version, ctor, properties }: PofType): void {
    if (!validIndex(typeId) || typeId < 1000 || !validIndex(version) || typeof ctor !== 'function' || !ctor.prototype ||
        ctor === Object || !Array.isArray(properties)) {
      throw new TypeError('Invalid POF registration')
    }
    if (this.byId.has(typeId) || this.byPrototype.has(ctor.prototype)) {
      throw new TypeError('Duplicate POF type ID or constructor')
    }
    const indexes = new Set<number>()
    const names = new Set<string>()
    const fields = Array.from(properties, field => {
      if (!field) throw new TypeError('Invalid POF property')
      const { index: id, name, type } = field
      if (!validIndex(id) || indexes.has(id) || typeof name !== 'string' || !name || names.has(name) ||
          ['__proto__', 'prototype', 'constructor'].includes(name) ||
          !['String', 'Integer', 'Long', 'Boolean'].includes(type)) {
        throw new TypeError('Invalid or duplicate POF property')
      }
      indexes.add(id)
      names.add(name)
      return Object.freeze({ index: id, name, type })
    }).sort((a, b) => a.index - b.index)
    const binding = Object.freeze({ typeId, version, ctor, properties: Object.freeze(fields) })
    this.byId.set(typeId, binding)
    this.byPrototype.set(ctor.prototype, binding)
  }

  serialize (value: unknown): Buffer {
    if (value === null || typeof value !== 'object') return this.codec.serialize(scalar(value))
    if (value instanceof Uint8Array) {
      return this.codec.serialize({ type: Buffer.isBuffer(value) ? 'Binary' : 'byte[]', value })
    }
    const binding = this.byPrototype.get(Object.getPrototypeOf(value))
    if (!binding) throw new TypeError('Unregistered POF type')
    const { typeId, version, properties } = binding
    const fields: [number, PofValue][] = []
    for (const field of properties) {
      const node = property(field, Reflect.get(value, field.name))
      if (node) fields.push([field.index, node])
    }
    return this.codec.serialize({ type: 'UserType', typeId, version, fields })
  }

  deserialize (bytes: Uint8Array): unknown {
    // v0 uses an empty byte sequence for absent event values. A POF null is framed.
    if (bytes.length === 0) return null
    const node = this.codec.deserialize(bytes)
    switch (node.type) {
      case 'null': return null
      case 'Integer': case 'Double': case 'Long': case 'String': case 'Boolean':
      case 'Binary': return node.value
      case 'byte[]': return Uint8Array.from(node.value)
      case 'UserType': {
        const binding = this.byId.get(node.typeId)
        if (!binding) throw new TypeError('Unregistered POF type ID ' + node.typeId)
        // Validate the entire record before running application constructors or setters.
        if (node.version !== binding.version) throw new Error('Unsupported POF data version ' + node.version)
        const fields = new Map(node.fields)
        const values = binding.properties.map(field => {
          const item = readProperty(field, fields.get(field.index))
          fields.delete(field.index)
          return item
        })
        if (fields.size) throw new Error('Unknown POF property')
        const value = new binding.ctor()
        binding.properties.forEach((field, i) => {
          if (!Reflect.set(value, field.name, values[i])) throw new TypeError('Cannot set POF property ' + field.name)
        })
        return value
      }
      default: throw new TypeError('Unsupported POF application type ' + node.type)
    }
  }
}
