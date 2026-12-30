/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { extractor } from './extractors'
import { filter, Filters } from './filters'
import { processor } from './processors'
import { validateViewPredicate, validateValueExtractor } from './view-predicate'

type Value = extractor.ValueExtractor

function validateMask (mask: number): void {
  if (!Number.isInteger(mask) || mask < 1 || mask > 63) throw new RangeError('Invalid event mask')
}

/** Match updates that change an extracted property of the value. Listener use only. */
export class ValueChangeEventFilter extends filter.MapEventFilter<unknown, unknown> {
  constructor (readonly extractor: Value) {
    super(filter.MapEventFilter.UPDATED)
    validateValueExtractor(extractor, 'projection')
    this['@class'] = 'util.filter.ValueChangeEventFilter'
    Object.freeze(this)
  }

  toJSON (key = '') {
    if (key) throw new TypeError('Expected an outermost event selector')
    return { '@class': this['@class'], extractor: this.extractor }
  }
}

/** The synthetic flag can indicate expiry, eviction or other server actions. */
export enum EventOrigin { Synthetic = 1, Natural = 2, Both = 3 }

/** Match events by event mask, source predicate and origin. */
export class CacheEventFilter extends filter.MapEventFilter<unknown, unknown> {
  constructor (mask: number, predicate: filter.Filter | null, readonly syntheticMask: EventOrigin) {
    super(mask, predicate ?? Filters.always())
    validateMask(mask)
    validateViewPredicate(this.filter!)
    if (![1, 2, 3].includes(syntheticMask)) throw new RangeError('Invalid event origin')
    this['@class'] = 'util.filter.CacheEventFilter'
    Object.freeze(this)
  }

  toJSON (key = '') {
    if (key) throw new TypeError('Expected an outermost event selector')
    return { '@class': this['@class'], mask: this.mask, filter: this.filter, syntheticMask: this.syntheticMask }
  }
}

/** POF-only listener selector. The server omits the old value. Request full delivery. */
export class SemiLiteEventFilter extends filter.MapEventFilter<unknown, unknown> {
  constructor (mask = filter.MapEventFilter.ALL, predicate: filter.Filter = Filters.always()) {
    super(mask, predicate)
    validateMask(mask)
    validateViewPredicate(predicate)
    this['@class'] = 'util.filter.MapEventTransformerFilter'
    Object.freeze(this)
  }

  toJSON (): never { throw new TypeError('Semi-lite events require POF') }
}

/** Pass the same conditional definition to addIndex and removeIndex. */
export class ConditionalExtractor extends extractor.ValueExtractor {
  readonly optimizeMV = true

  constructor (readonly filter: filter.Filter, readonly extractor: Value, readonly forwardIndex = false) {
    super('util.extractor.ConditionalExtractor')
    validateViewPredicate(filter)
    validateValueExtractor(extractor, 'projection')
    if (typeof forwardIndex !== 'boolean') throw new TypeError('Expected boolean forwardIndex')
    Object.freeze(this)
  }
}

export interface TaskOptions {
  /** Server scheduling priority. Standard, first or immediate. */
  schedulingPriority?: 0 | 1 | 2
  /** Milliseconds, 0 for the server default or -1 for unlimited. */
  executionTimeout?: number
  /** Milliseconds, 0 for the server default or -1 for unlimited. */
  requestTimeout?: number
}

function task (options: TaskOptions) {
  const { schedulingPriority = 0, executionTimeout = 0, requestTimeout = 0 } = options
  if (![0, 1, 2].includes(schedulingPriority)) throw new RangeError('Invalid scheduling priority')
  for (const timeout of [executionTimeout, requestTimeout]) {
    if (!Number.isSafeInteger(timeout) || timeout < -1) throw new RangeError('Invalid task timeout')
  }
  return Object.freeze({ schedulingPriority, executionTimeout, requestTimeout })
}

/** Set scheduling and time limits for a server query. */
export class PriorityFilter extends filter.Filter {
  readonly options: Required<TaskOptions>

  constructor (readonly filter: filter.Filter, options: TaskOptions = {}) {
    super('util.filter.PriorityFilter')
    validateViewPredicate(filter)
    this.options = task(options)
    Object.freeze(this)
  }

  toJSON () { return { '@class': this['@class'], filter: this.filter, ...this.options } }
}

/** Server-side task settings are independent of the client RPC deadline. */
export class PriorityProcessor<K = any, V = any, R = any> extends processor.EntryProcessor<K, V, R> {
  readonly options: Required<TaskOptions>

  constructor (readonly delegate: processor.EntryProcessor<K, V, R>, options: TaskOptions = {}) {
    super('util.processor.PriorityProcessor')
    if (!(delegate instanceof processor.EntryProcessor)) throw new TypeError('Expected an entry processor')
    this.options = task(options)
    Object.freeze(this)
  }

  toJSON () { return { '@class': this['@class'], processor: this.delegate, ...this.options } }
}
