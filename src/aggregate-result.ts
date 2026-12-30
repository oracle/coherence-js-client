/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { aggregator } from './aggregators'
import type { PofValue } from './pof'

/** @internal Preserve existing result shapes except explicitly requested primitive types. */
export interface NumericResultPlan {
  validate (node: PofValue): void
  convert (value: any): unknown
}

/** Capture the expected result before dispatch; later application mutation cannot change it. */
export function numericResultPlan (agent: unknown, depth = 0): NumericResultPlan | undefined {
  if (depth > 64) throw new TypeError('Aggregation result nesting limit exceeded')
  if (agent instanceof aggregator.PrimitiveAggregator) {
    const long = agent instanceof aggregator.LongSumAggregator || agent instanceof aggregator.LongMinAggregator ||
      agent instanceof aggregator.LongMaxAggregator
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
  if (agent instanceof aggregator.PriorityAggregator) return numericResultPlan(agent['aggregator'], depth + 1)
  if (agent instanceof aggregator.CompositeAggregator) {
    const plans = agent.aggregators.map(child => numericResultPlan(child, depth + 1))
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
  if (agent instanceof aggregator.GroupAggregator) {
    const child = numericResultPlan(agent['aggregator'], depth + 1)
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
