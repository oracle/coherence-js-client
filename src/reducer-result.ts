/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { aggregator } from './aggregators'
import { KeyIdentity, KeySpace } from './key-identity'
import type { PofValue } from './pof'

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
