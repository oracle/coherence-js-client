/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { AggregatePlan } from './aggregate-result'
import type { KeyIdentity, KeySpace } from './key-identity'
import type { PofValue } from './pof'

export interface ReducerResultCheck {
  readonly plan: AggregatePlan
  readonly space: KeySpace
  readonly expected?: ReadonlySet<KeyIdentity>
}

function badShape (): never { throw new TypeError('Invalid POF aggregation result shape') }

/** Validate all containers first. A reducer's uniqueness scope spans its group labels. */
export function pofReducerMaps (root: PofValue, plan: AggregatePlan): ReadonlyMap<PofValue, Set<KeyIdentity>> {
  const scopes = new Map<AggregatePlan, Set<KeyIdentity>>()
  const maps = new Map<PofValue, Set<KeyIdentity>>()
  const visit = (node: PofValue, current: AggregatePlan): void => {
    if (current.kind === 'value') return
    if (current.kind === 'composite') {
      if ((node.type !== 'List' && node.type !== 'Object[]') ||
          node.type === 'Object[]' && node.elementType !== undefined || node.value.length !== current.children.length) badShape()
      current.children.forEach((child, i) => visit(node.value[i], child))
      return
    }
    if (node.type === 'UserType' && node.typeId === 17 && node.version === 0 && node.fields.length === 0) return
    if (node.type !== 'Map') badShape()
    if (current.kind === 'reduce') {
      const seen = scopes.get(current) ?? new Set<KeyIdentity>()
      scopes.set(current, seen)
      maps.set(node, seen)
    } else node.value.forEach(([, value]) => visit(value, current.child))
  }
  visit(root, plan)
  return maps
}
