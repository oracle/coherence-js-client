/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { aggregator } from './aggregators'
import { JsonResultNode, JsonResultTree } from './json-result'
import type { KeyIdentity, KeySpace } from './key-identity'
import type { util } from './util'

/** @internal Capture result structure before asynchronous dispatch. */
export type JsonAggregatePlan =
  | { readonly kind: 'value', readonly numeric: boolean }
  | { readonly kind: 'reduce' }
  | { readonly kind: 'composite', readonly children: readonly JsonAggregatePlan[] }
  | { readonly kind: 'group', readonly child: JsonAggregatePlan }

export function jsonAggregatePlan (agent: unknown, depth = 0): JsonAggregatePlan {
  if (depth > 64) throw new TypeError('Aggregation result nesting limit exceeded')
  if (agent instanceof aggregator.PriorityAggregator) return jsonAggregatePlan(agent['aggregator'], depth + 1)
  if (agent instanceof aggregator.CompositeAggregator) {
    return { kind: 'composite', children: agent.aggregators.map(child => jsonAggregatePlan(child, depth + 1)) }
  }
  if (agent instanceof aggregator.GroupAggregator) return { kind: 'group', child: jsonAggregatePlan(agent['aggregator'], depth + 1) }
  if (agent instanceof aggregator.ReducerAggregator) return { kind: 'reduce' }
  return { kind: 'value', numeric: agent instanceof aggregator.AbstractDoubleAggregator }
}

function badShape (): never { throw new TypeError('Invalid JSON aggregation result') }

function rows (node: JsonResultNode): JsonResultNode[] {
  if (node.items) return node.items
  if (!node.fields) badShape()
  const entries = node.fields.get('entries')
  if (entries) return entries.items ?? badShape()
  // Java can omit an empty entries array. This still requires a map wrapper.
  if (node.fields.size === 1 && node.fields.has('@class')) return []
  return badShape()
}

function field (node: JsonResultNode, name: string): JsonResultNode {
  return node.fields?.get(name) ?? badShape()
}

function validate (node: JsonResultNode | undefined, plan: JsonAggregatePlan): void {
  if (plan.kind === 'value') return // An omitted nullable value is restored below.
  if (!node) badShape()
  if (plan.kind === 'composite') {
    if (!node.items || node.items.length !== plan.children.length) badShape()
    plan.children.forEach((child, i) => validate(node.items![i], child))
    return
  }
  for (const row of rows(node)) {
    if (!row.fields) badShape()
    if (plan.kind === 'reduce') field(row, 'key')
    else validate(row.fields.get('value'), plan.child)
  }
}

export function jsonAggregateResult (bytes: Uint8Array, plan: JsonAggregatePlan,
                                     serializer: util.Serializer, space: KeySpace,
                                     expected?: ReadonlySet<KeyIdentity>): unknown {
  // CacheService v1 represents a null scalar with an empty BytesValue.
  // It is not an empty map or a missing composite result.
  if (!bytes.length) {
    if (plan.kind === 'value') return null
    badShape()
  }
  const tree = new JsonResultTree(bytes, serializer)
  validate(tree.root, plan)
  const reader = new JsonAggregateReader(tree, space, expected)
  reader.keys(tree.root, plan)
  return reader.decode(tree.root, plan)
}

class JsonAggregateReader {
  private readonly reducerKeys = new Map<JsonResultNode, unknown[]>()

  constructor (private readonly tree: JsonResultTree, private readonly space: KeySpace,
               private readonly expected?: ReadonlySet<KeyIdentity>) {}

  /** Validate every reducer key before decoding any result values. */
  keys (node: JsonResultNode, plan: JsonAggregatePlan): void {
    if (plan.kind === 'composite') {
      plan.children.forEach((child, i) => this.keys(node.items![i], child))
    } else if (plan.kind === 'group') {
      for (const row of rows(node)) {
        const value = row.fields!.get('value')
        if (value) this.keys(value, plan.child)
      }
    } else if (plan.kind === 'reduce') {
      const seen = new Set<KeyIdentity>()
      this.reducerKeys.set(node, rows(node).map(row => {
        const [id, key] = this.space.read(this.tree.frame(field(row, 'key')))
        if (seen.has(id)) throw new TypeError('Duplicate reducer result key')
        if (this.expected && !this.expected.has(id)) throw new TypeError('Unexpected reducer result key')
        seen.add(id)
        return key
      }))
    }
  }

  private value (node?: JsonResultNode): unknown { return node ? this.tree.decodeAggregate(node) : null }

  private copy (node: JsonResultNode, overrides: Record<string, unknown>): unknown {
    const fields = new Map([...node.fields!].map(([name, child]) =>
      [name, Object.prototype.hasOwnProperty.call(overrides, name) ? overrides[name] : this.value(child)]))
    for (const [name, value] of Object.entries(overrides)) fields.set(name, value)
    return Object.fromEntries(fields)
  }

  decode (node: JsonResultNode | undefined, plan: JsonAggregatePlan): unknown {
    if (plan.kind === 'value') {
      const value = this.value(node)
      return plan.numeric && typeof value === 'string' ? Number(value) : value
    }
    if (!node) badShape()
    if (plan.kind === 'composite') return plan.children.map((child, i) => this.decode(node.items![i], child))
    const entries = rows(node).map((row, i) => this.copy(row, {
      key: plan.kind === 'reduce' ? this.reducerKeys.get(node)![i] : this.value(row.fields!.get('key')),
      value: plan.kind === 'reduce' ? this.value(row.fields!.get('value')) : this.decode(row.fields!.get('value'), plan.child)
    }))
    return node.items ? entries : this.copy(node, { entries })
  }
}
