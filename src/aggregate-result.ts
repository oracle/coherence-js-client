/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { PofSerializer, type PofValue } from './pof'

/** @internal Each reducer position has its own identity, even for a reused child. */
export type AggregatePlan =
  | { readonly kind: 'value', readonly numeric?: 'json' | 'Long' | 'Double', readonly recordMode?: 0 | 1, readonly searchLimit?: number }
  | { readonly kind: 'reduce' }
  | { readonly kind: 'composite', readonly children: readonly AggregatePlan[] }
  | { readonly kind: 'group', readonly child: AggregatePlan }

export function hasReducer (plan: AggregatePlan): boolean {
  switch (plan.kind) {
    case 'reduce': return true
    case 'group': return hasReducer(plan.child)
    case 'composite': return plan.children.some(hasReducer)
    default: return false
  }
}

// The outgoing frame already passed control validation. Read only the fields
// governing results, without inspecting application operands or calling writers.
export function pofAggregatePlan (bytes: Uint8Array): AggregatePlan {
  const invalid = () => new TypeError('Invalid POF aggregation control')
  function plan (node?: PofValue): AggregatePlan {
    if (node?.type !== 'UserType') throw invalid()
    const field = (i: number) => node.fields.find(([index]) => i === index)?.[1]
    switch (node.typeId) {
      case 39: return plan(field(10)) // PriorityAggregator
      case 250: return { kind: 'reduce' }
      case 34: return { kind: 'group', child: plan(field(1)) }
      case 26: {
        const list = field(0)
        if (list?.type !== 'Object[]' || !list.value.length) throw invalid()
        return { kind: 'composite', children: list.value.map(plan) }
      }
      case 36: case 37: case 38: return { kind: 'value', numeric: 'Long' }
      case 30: case 31: case 32: case 33: return { kind: 'value', numeric: 'Double' }
      case 251: {
        const mode = field(0)
        if (mode?.type !== 'Integer' || (mode.value !== 0 && mode.value !== 1)) throw invalid()
        return { kind: 'value', recordMode: mode.value }
      }
      case 925: {
        const limit = field(3)
        if (limit?.type !== 'Integer') throw invalid()
        return { kind: 'value', searchLimit: limit.value }
      }
      default: return { kind: 'value' }
    }
  }
  return plan(new PofSerializer().deserialize(bytes))
}

/** @internal Preserve existing result shapes except explicitly requested primitive types. */
export interface NumericResultPlan {
  validate (node: PofValue): void
  convert (value: any): unknown
}

export function numericResultPlan (plan: AggregatePlan): NumericResultPlan | undefined {
  if (plan.kind === 'value' && (plan.numeric === 'Long' || plan.numeric === 'Double')) {
    const long = plan.numeric === 'Long'
    return {
      validate (node) {
        if (node.type === 'null' || node.type === (long ? 'Long' : 'Double')) return
        // POF has compact constants for the three non-finite double values.
        if (!long && node.type === 'Compact' && typeof node.value === 'number' && !Number.isFinite(node.value)) return
        throw new TypeError('Expected POF ' + (long ? 'Long' : 'Double') + ' aggregation result')
      },
      convert: value => value === null || long || typeof value === 'number' ? value : value.value
    }
  }
  if (plan.kind === 'composite') {
    const plans = plan.children.map(numericResultPlan)
    if (!plans.some(Boolean)) return undefined
    return {
      validate (node) {
        if ((node.type !== 'List' && node.type !== 'Object[]') ||
            node.type === 'Object[]' && node.elementType !== undefined || node.value.length !== plans.length) {
          throw new TypeError('Invalid POF numeric composite result')
        }
        plans.forEach((plan, i) => plan?.validate(node.value[i]))
      },
      convert: values => values.map((value: unknown, i: number) => plans[i]?.convert(value) ?? value)
    }
  }
  if (plan.kind === 'group') {
    const child = numericResultPlan(plan.child)
    if (!child) return undefined
    return {
      validate (node) {
        if (node.type === 'UserType' && node.typeId === 17 && node.version === 0 && node.fields.length === 0) return
        if (node.type !== 'Map') throw new TypeError('Invalid POF numeric group result')
        node.value.forEach(([, value]) => child.validate(value))
      },
      convert: (values: Map<unknown, unknown>) => new Map(Array.from(values, ([key, value]) => [key, child.convert(value)]))
    }
  }
  return undefined
}
