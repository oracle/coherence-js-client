/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { aggregator } from './aggregators'
import type { filter } from './filters'
import type { NamedCacheClient } from './named-cache-client'
import type { Session } from './session'
import { checkViewSelection, validateViewPredicate } from './view-predicate'
import { pack, unpack } from './v1/protocol'
import { withAggregationStream } from './v1/transport'

export interface ContinuousAggregationOptions {
  /** Cancel the call. A submitted registration or removal may already have taken effect. */
  signal?: AbortSignal
  /** Absolute date or Unix time in milliseconds, shared by negotiation, ensure and operation. */
  deadline?: Date | number
}

/**
 * A frozen definition shared by equivalent filters and aggregators on a cache.
 * Closing a client leaves the registration in place. Remove only definitions you own.
 */
export interface ContinuousAggregation<R> {
  /** Install the aggregation on the backing service. */
  register (options?: ContinuousAggregationOptions): Promise<void>
  /** Read the maintained result. Empty aggregates can return null. */
  query (options?: ContinuousAggregationOptions): Promise<R | null>
  /** Remove the shared registration for all clients. */
  remove (options?: ContinuousAggregationOptions): Promise<void>
}

const supported = new Map<object, string>([
  [aggregator.CountAggregator.prototype, 'aggregator.Count'],
  [aggregator.MinAggregator.prototype, 'aggregator.ComparableMin'],
  [aggregator.MaxAggregator.prototype, 'aggregator.ComparableMax'],
  [aggregator.SumAggregator.prototype, 'aggregator.BigDecimalSum'],
  [aggregator.AverageAggregator.prototype, 'aggregator.BigDecimalAverage'],
  [aggregator.DistinctValuesAggregator.prototype, 'aggregator.DistinctValues']
])

const ns = 'coherence.cache.v1.'
type Operation = 'Register' | 'Query' | 'Remove'

/** @internal Use the same serialized predicate, agent and result codec as aggregate(). */
export function defineAggregation<K, V, R> (
  cache: NamedCacheClient<K, V>, session: Session, lifetime: AbortSignal,
  predicate: filter.Filter, agent: aggregator.EntryAggregator<K, V>, decoder: (encoded: Uint8Array) => (bytes: Buffer) => R | null
): ContinuousAggregation<R> {
  validateViewPredicate(predicate)
  if (!(agent instanceof aggregator.EntryAggregator) || !supported.has(Object.getPrototypeOf(agent)) ||
      supported.get(Object.getPrototypeOf(agent)) !== agent['@class']) {
    throw new TypeError('Unsupported continuous aggregator')
  }
  const request = cache.getRequestFactory().aggregate(predicate, agent)
  const definition = { filter: request.getFilter_asU8(), aggregator: request.getAggregator_asU8() }
  const decode = decoder(definition.aggregator)
  const format = cache.getSerializer().format
  checkViewSelection(format, definition.filter)

  async function execute (operation: Operation, options: ContinuousAggregationOptions = {}) {
    const signal = options.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime
    signal.throwIfAborted()
    const deadline = Number(options.deadline ?? session.callOptions().deadline ?? Infinity)
    const budget = { deadline, signal }
    return withAggregationStream(session, format, async service => {
      const ensure = pack(ns + 'EnsureCacheRequest', { cache: cache.name })
      const reply = await service.request('EnsureCache', undefined, ensure, budget)
      if (!reply?.target || reply.target < 0 || reply.message) throw new Error('Invalid continuous aggregation cache ID or payload')
      const payload = pack(ns + 'ContinuousAggregationRequest', { operation, ...definition })
      return service.request('ContinuousAggregation', reply.target, payload, budget)
    })
  }

  async function change (operation: 'Register' | 'Remove', options?: ContinuousAggregationOptions): Promise<void> {
    if (await execute(operation, options)) throw new Error('Unexpected continuous aggregation ' + operation + ' response')
  }

  return Object.freeze({
    register: (options?: ContinuousAggregationOptions) => change('Register', options),
    remove: (options?: ContinuousAggregationOptions) => change('Remove', options),
    async query (options?: ContinuousAggregationOptions) {
      const reply = await execute('Query', options)
      return decode(unpack<{ value: Buffer }>('google.protobuf.BytesValue', reply?.message).value)
    }
  })
}
