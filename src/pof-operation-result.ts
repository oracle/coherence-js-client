/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { type AggregatePlan, numericResultPlan } from './aggregate-result'
import type { KeyIdentity, KeySpace } from './key-identity'
import type { PofContext } from './pof-context'
import { type ProcessorResultPlan, validateProcessorPof } from './processor-result'
import { QueryResult } from './vectors'

/** Both transports bind the result shape to the owned control bytes before I/O. */
export function aggregateReader (codec: PofContext, plan: AggregatePlan, space: KeySpace,
                                 expected?: ReadonlySet<KeyIdentity>) {
  const reducers = plan.kind === 'value' ? undefined : { plan, space, expected }
  const numeric = numericResultPlan(plan)
  return (bytes?: Uint8Array) => {
    if (plan.kind === 'value' && plan.recordMode !== undefined) {
      if (!bytes) throw new Error('Missing POF query record')
      return codec.deserializeQueryRecord(bytes, plan.recordMode)
    }
    if (numeric && !bytes) throw new Error('Missing POF numeric aggregation result')
    const value = bytes ? codec.deserializeResult(bytes, numeric, reducers) : undefined
    if (plan.kind === 'value' && plan.searchLimit !== undefined &&
        (!Array.isArray(value) || value.length > plan.searchLimit || !value.every(row => row instanceof QueryResult))) {
      throw new TypeError('Invalid POF similarity search results')
    }
    return value
  }
}

export function processorResult<R> (codec: PofContext, bytes: Uint8Array, plan?: ProcessorResultPlan): R {
  return codec.deserializeResult(bytes, undefined, undefined,
    plan ? node => validateProcessorPof(node, plan) : undefined) as R
}
