/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { AggregatePlan } from './aggregate-result'
import { primitiveAggregateType } from './json-control'
import { JsonResultNode, JsonResultTree } from './json-result'
import { type KeyIdentity, type KeySpace, normalizeJsonKeyBytes } from './key-identity'
import type { util } from './util'

// Inspect the exact aliases the server receives, including controls produced by
// application encoders. The JSON control validator already bounds this tree.
export function jsonAggregatePlan (bytes: Uint8Array): AggregatePlan {
  function plan (node: any): AggregatePlan {
    const type = node['@class'].replace(/^util\./, '')
    switch (type) {
      case 'aggregator.PriorityAggregator': return plan(node.aggregator)
      case 'aggregator.CompositeAggregator': return { kind: 'composite', children: node.aggregators.map(plan) }
      case 'aggregator.GroupAggregator': return { kind: 'group', child: plan(node.aggregator) }
      case 'aggregator.ReducerAggregator': return { kind: 'reduce' }
      case 'aggregator.ComparableMin':
        if (node.comparator != null) return { kind: 'value' }
        return { kind: 'value', numeric: 'json' }
      case 'aggregator.BigDecimalSum':
      case 'aggregator.BigDecimalAverage':
      case 'aggregator.DistinctValues': return { kind: 'value', numeric: 'json' }
      default: return { kind: 'value', numeric: primitiveAggregateType(type) }
    }
  }
  return plan(JSON.parse(Buffer.from(bytes).toString('utf8', 1)))
}

// JsonResultTree already checked the grammar. Preserve the original integer
// digits and restrict Java's special strings to Double result positions.
function primitiveResult (kind: 'Long' | 'Double', token: string): bigint | number | null {
  if (token === 'null') return null
  if (kind === 'Long') {
    if (token.length <= 20 && /^-?\d+$/.test(token)) {
      const value = BigInt(token)
      if (BigInt.asIntN(64, value) === value) return value
    }
    throw new TypeError('Invalid JSON Long aggregate result')
  }
  const value = JSON.parse(token)
  if (Number.isFinite(value)) return value
  if (value === 'NaN' || value === 'Infinity' || value === '-Infinity') return Number(value)
  throw new TypeError('Invalid JSON Double aggregate result')
}

function badShape (): never { throw new TypeError('Invalid JSON aggregation result') }

function rows (node: JsonResultNode): JsonResultNode[] {
  // An unrelated @class alone cannot stand in for an empty result map.
  return node.items ?? node.fields?.get('entries')?.items ?? badShape()
}

function field (node: JsonResultNode, name: string): JsonResultNode {
  return node.fields?.get(name) ?? badShape()
}

export function jsonAggregateResult (bytes: Uint8Array, plan: AggregatePlan,
                                     serializer: util.Serializer, space: KeySpace,
                                     expected?: ReadonlySet<KeyIdentity>): unknown {
  // CacheService v1 represents a null scalar with an empty BytesValue.
  // It is not an empty map or a missing composite result.
  if (!bytes.length) {
    if (plan.kind === 'value') return null
    badShape()
  }
  const tree = new JsonResultTree(bytes, serializer)
  const reader = new JsonAggregateReader(tree, space, expected)
  return reader.read(plan)
}

class JsonAggregateReader {
  private readonly primitives = new Map<JsonResultNode, bigint | number | null>()
  private readonly seen = new Map<AggregatePlan, Set<KeyIdentity>>()
  private readonly keyFrames = new Map<JsonResultNode, Buffer>()
  private readonly reducerKeys = new Map<JsonResultNode, unknown>()

  constructor (private readonly tree: JsonResultTree, private readonly space: KeySpace,
               private readonly expected?: ReadonlySet<KeyIdentity>) {}

  read (plan: AggregatePlan): unknown {
    this.validate(this.tree.root, plan)
    // Only invoke key handlers once the whole reply passes the wire checks.
    for (const [row, frame] of this.keyFrames) this.reducerKeys.set(row, this.space.read(frame)[1])
    return this.decode(this.tree.root, plan)
  }

  private validate (node: JsonResultNode | undefined, plan: AggregatePlan): void {
    if (plan.kind === 'value') {
      // A group can omit its null result. Validate all present primitive
      // slots before calling a key handler or decoding any custom sibling.
      if (node && (plan.numeric === 'Long' || plan.numeric === 'Double')) {
        this.primitives.set(node, primitiveResult(plan.numeric, this.tree.token(node)))
      }
      return
    }
    if (!node) badShape()
    if (plan.kind === 'composite') {
      if (!node.items || node.items.length !== plan.children.length) badShape()
      plan.children.forEach((child, i) => this.validate(node.items![i], child))
      return
    }
    for (const row of rows(node)) {
      if (!row.fields) badShape()
      if (plan.kind === 'group') {
        this.validate(row.fields.get('value'), plan.child)
        continue
      }
      const frame = this.tree.frame(field(row, 'key'))
      const id = this.space.wireIdentity(normalizeJsonKeyBytes(frame))
      const seen = this.seen.get(plan) ?? new Set<KeyIdentity>()
      if (seen.has(id)) throw new TypeError('Duplicate reducer result key')
      if (this.expected && !this.expected.has(id)) throw new TypeError('Unexpected reducer result key')
      seen.add(id)
      this.seen.set(plan, seen)
      this.keyFrames.set(row, frame)
    }
  }

  private value (node?: JsonResultNode): unknown { return node ? this.tree.decodeAggregate(node) : null }

  private copy (node: JsonResultNode, overrides: Record<string, unknown>): unknown {
    const fields = new Map([...node.fields!].map(([name, child]) =>
      [name, Object.prototype.hasOwnProperty.call(overrides, name) ? overrides[name] : this.value(child)]))
    for (const [name, value] of Object.entries(overrides)) fields.set(name, value)
    return Object.fromEntries(fields)
  }

  private decode (node: JsonResultNode | undefined, plan: AggregatePlan): unknown {
    if (plan.kind === 'value') {
      if (node && this.primitives.has(node)) return this.primitives.get(node)
      const value = this.value(node)
      return plan.numeric === 'json' && typeof value === 'string' ? Number(value) : value
    }
    if (!node) badShape()
    if (plan.kind === 'composite') return plan.children.map((child, i) => this.decode(node.items![i], child))
    const entries = rows(node).map(row => this.copy(row, {
      key: plan.kind === 'reduce' ? this.reducerKeys.get(row) : this.value(row.fields!.get('key')),
      value: plan.kind === 'reduce' ? this.value(row.fields!.get('value')) : this.decode(row.fields!.get('value'), plan.child)
    }))
    return node === this.tree.root || node.items ? entries : this.copy(node, { entries })
  }
}
