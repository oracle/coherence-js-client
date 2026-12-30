/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { extractor, Extractors } from './extractors'
import type { util } from './util'

function checkComparator (value: util.Comparator): void {
  if (!value || typeof value['@class'] !== 'string' || !value['@class'].startsWith('comparator.')) {
    throw new TypeError('Expected a comparator')
  }
}

// Coherence JSON reads @class before ordinary properties. Assign arguments
// in the constructor body so TS parameter properties cannot precede @class.

/** Natural ordering, or a null-safe delegate. Nulls sort first by default. */
export class SafeComparator implements util.Comparator {
  readonly '@class' = 'comparator.SafeComparator'
  readonly nullFirst: boolean
  readonly comparator?: util.Comparator

  constructor (nullFirst?: boolean)
  constructor (comparator: util.Comparator, nullFirst?: boolean)
  constructor (order: boolean | util.Comparator = true, nullFirst = true) {
    if (typeof order === 'boolean') {
      this.nullFirst = order
    } else {
      checkComparator(order)
      if (typeof nullFirst !== 'boolean') throw new TypeError('Expected a boolean nullFirst')
      this.comparator = order
      this.nullFirst = nullFirst
    }
    Object.freeze(this)
  }
}

/** Order values by an extracted property, dotted path or value extractor. */
export class ExtractorComparator implements util.Comparator {
  readonly '@class' = 'comparator.ExtractorComparator'
  readonly extractor: extractor.ValueExtractor

  constructor (value: string | extractor.ValueExtractor) {
    if (typeof value === 'string') {
      if (value.split('.').some(part => !part.trim())) throw new TypeError('Empty comparator property')
      value = Extractors.chained(value)
    }
    if (!(value instanceof extractor.ValueExtractor) || value instanceof extractor.KeyExtractor ||
        value instanceof extractor.PofExtractor) {
      throw new TypeError('Expected a value extractor for comparison')
    }
    this.extractor = value
    Object.freeze(this)
  }
}

/** Reverse the delegate's ordering, or natural ordering if omitted. */
export class InverseComparator implements util.Comparator {
  readonly '@class' = 'comparator.InverseComparator'
  readonly comparator?: util.Comparator

  constructor (comparator?: util.Comparator) {
    if (comparator !== undefined) {
      checkComparator(comparator)
      this.comparator = comparator
    }
    Object.freeze(this)
  }
}

/** Compare in the given order, applying each subsequent comparator to break ties. */
export class ChainedComparator implements util.Comparator {
  readonly '@class' = 'comparator.ChainedComparator'
  readonly comparators: readonly util.Comparator[]

  constructor (comparators: readonly util.Comparator[]) {
    if (!Array.isArray(comparators) || !comparators.length) throw new TypeError('Expected a non-empty comparator chain')
    const copy = Array.from(comparators)
    copy.forEach(checkComparator)
    this.comparators = Object.freeze(copy)
    Object.freeze(this)
  }
}

/** @internal Extrema compare extracted values, without access to their entries. */
export function validateValueComparator (order: util.Comparator): void {
  let remaining = 65536
  const path = new Set<object>()
  function visit (value: object, depth: number, body: () => void) {
    if (!value || path.has(value) || depth > 64 || --remaining < 0) throw new TypeError('Invalid value comparator')
    path.add(value)
    try { body() } finally { path.delete(value) }
  }
  function property (value: extractor.ValueExtractor, depth: number): void {
    visit(value, depth, () => {
      const type = Object.getPrototypeOf(value)
      if (value['@class'] !== 'extractor.' + type.constructor.name) throw new TypeError('Invalid comparator extractor alias')
      if (type === extractor.IdentityExtractor.prototype) return
      const named = value as extractor.UniversalExtractor
      if (type === extractor.UniversalExtractor.prototype && typeof named['name'] === 'string' &&
          named['name'].trim() && (named['params'] === undefined || Array.isArray(named['params']) && !named['params'].length)) return
      const chain = value as extractor.ChainedExtractor
      if (type === extractor.ChainedExtractor.prototype && Array.isArray(chain.extractors) && chain.extractors.length) {
        chain.extractors.forEach(child => property(child, depth + 1))
        return
      }
      throw new TypeError('Expected a materialized value comparator extractor')
    })
  }
  function check (value: util.Comparator, depth: number): void {
    visit(value, depth, () => {
      const type = Object.getPrototypeOf(value)
      if (value['@class'] !== 'comparator.' + type.constructor.name) throw new TypeError('Invalid value comparator alias')
      if (type === ExtractorComparator.prototype) return property((value as ExtractorComparator).extractor, depth + 1)
      if (type === ChainedComparator.prototype) {
        const children = (value as ChainedComparator).comparators
        if (!Array.isArray(children) || !children.length) throw new TypeError('Empty value comparator')
        children.forEach(child => check(child, depth + 1))
        return
      }
      if (type === SafeComparator.prototype || type === InverseComparator.prototype) {
        const delegate = (value as SafeComparator | InverseComparator).comparator
        if (type === SafeComparator.prototype && typeof (value as SafeComparator).nullFirst !== 'boolean') {
          throw new TypeError('Invalid comparator null ordering')
        }
        if (delegate !== undefined) check(delegate, depth + 1)
        return
      }
      throw new TypeError('Expected a built-in value comparator')
    })
  }
  check(order, 0)
}
