/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { aggregator } from './aggregators'
import { JsonResultNode, JsonResultTree } from './json-result'
import { KeyIdentity, KeySpace } from './key-identity'
import type { PofValue } from './pof'
import type { util } from './util'

/** @internal Only reducer map keys represent cache keys; group labels are values. */
export type ReducerResultPlan =
  | { readonly kind: 'reduce' }
  | { readonly kind: 'composite', readonly children: readonly (ReducerResultPlan | undefined)[] }
  | { readonly kind: 'group', readonly child: ReducerResultPlan }

export interface ReducerResultCheck {
  readonly plan: ReducerResultPlan
  readonly space: KeySpace
  readonly expected?: ReadonlySet<KeyIdentity>
}

export function reducerResultPlan (agent: unknown, depth = 0): ReducerResultPlan | undefined {
  if (depth > 64) throw new TypeError('Aggregation result nesting limit exceeded')
  if (agent instanceof aggregator.ReducerAggregator) return { kind: 'reduce' }
  if (agent instanceof aggregator.PriorityAggregator) return reducerResultPlan(agent['aggregator'], depth + 1)
  if (agent instanceof aggregator.GroupAggregator) {
    const child = reducerResultPlan(agent['aggregator'], depth + 1)
    return child && { kind: 'group', child }
  }
  if (agent instanceof aggregator.CompositeAggregator) {
    const children = agent.aggregators.map(child => reducerResultPlan(child, depth + 1))
    return children.some(Boolean) ? { kind: 'composite', children } : undefined
  }
  return undefined
}

function badShape (): never { throw new TypeError('Invalid reducer aggregation result') }

export function pofReducerMaps (root: PofValue, plan: ReducerResultPlan): ReadonlySet<PofValue> {
  const maps = new Set<PofValue>()
  const visit = (node: PofValue, current: ReducerResultPlan): void => {
    if (current.kind === 'composite') {
      if ((node.type !== 'List' && node.type !== 'Object[]') ||
          node.type === 'Object[]' && node.elementType !== undefined || node.value.length !== current.children.length) badShape()
      current.children.forEach((child, i) => { if (child) visit(node.value[i], child) })
      return
    }
    if (node.type === 'UserType' && node.typeId === 17 && node.version === 0 && node.fields.length === 0) return
    if (node.type !== 'Map') badShape()
    if (current.kind === 'reduce') maps.add(node)
    else node.value.forEach(([, value]) => visit(value, current.child))
  }
  visit(root, plan)
  return maps
}

function rows (node: JsonResultNode): JsonResultNode[] {
  if (node.items) return node.items
  if (!node.fields) badShape()
  const entries = node.fields.get('entries')
  if (entries) return entries.items ?? badShape()
  if (node.fields.size === 1 && node.fields.has('@class')) return []
  return badShape()
}

function field (node: JsonResultNode, name: string): JsonResultNode {
  return node.fields?.get(name) ?? badShape()
}

function validateJson (node: JsonResultNode, plan: ReducerResultPlan): void {
  if (plan.kind === 'composite') {
    if (!node.items || node.items.length !== plan.children.length) badShape()
    plan.children.forEach((child, i) => { if (child) validateJson(node.items![i], child) })
    return
  }
  for (const row of rows(node)) {
    if (plan.kind === 'reduce') field(row, 'key')
    else validateJson(field(row, 'value'), plan.child)
  }
}

export function jsonReducerResult (bytes: Uint8Array, plan: ReducerResultPlan,
                                   serializer: util.Serializer, space: KeySpace,
                                   expected?: ReadonlySet<KeyIdentity>): unknown {
  const tree = new JsonResultTree(bytes, serializer)
  validateJson(tree.root, plan)
  return new JsonReducerReader(tree, space, expected).decode(tree.root, plan)
}

class JsonReducerReader {
  constructor (private readonly tree: JsonResultTree, private readonly space: KeySpace,
               private readonly expected?: ReadonlySet<KeyIdentity>) {}

  private copy (node: JsonResultNode, name: string, value: unknown): unknown {
    return Object.fromEntries([...node.fields!].map(([fieldName, child]) =>
      [fieldName, fieldName === name ? value : this.tree.decode(child)]))
  }

  decode (node: JsonResultNode, current: ReducerResultPlan): unknown {
    if (current.kind === 'composite') {
      return node.items!.map((item, i) => {
        const child = current.children[i]
        return child ? this.decode(item, child) : this.tree.decode(item)
      })
    }
    const entries = rows(node)
    const values = current.kind === 'reduce' ? this.reduce(entries) : entries.map(row =>
      this.copy(row, 'value', this.decode(field(row, 'value'), current.child)))
    return node.items ? values : this.copy(node, 'entries', values)
  }

  private reduce (entries: JsonResultNode[]): unknown[] {
    const seen = new Set<KeyIdentity>()
    // Validate all keys before decoding their result values or returning rows.
    const keys = entries.map(row => {
      const [id, key] = this.space.read(this.tree.frame(field(row, 'key')))
      if (seen.has(id)) throw new TypeError('Duplicate reducer result key')
      if (this.expected && !this.expected.has(id)) throw new TypeError('Unexpected reducer result key')
      seen.add(id)
      return key
    })
    return entries.map((row, i) => this.copy(row, 'key', keys[i]))
  }
}
