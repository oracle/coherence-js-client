/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { reviveKeyNumber } from './json-key'
import { extractor } from './extractors'
import { filter } from './filters'
import { PofSerializer, PofValue } from './pof'
import type { util } from './util'

// A view must be able to use the same stateless predicate for queries and
// event selection. In particular, association and key restrictions are not
// valid listener predicates. Accept only known concrete filter classes.
const predicates = new Map<object, string>([
  filter.AllFilter, filter.AlwaysFilter, filter.AndFilter, filter.AnyFilter,
  filter.BetweenFilter, filter.ContainsAllFilter, filter.ContainsAnyFilter,
  filter.ContainsFilter, filter.EqualsFilter, filter.GreaterEqualsFilter,
  filter.GreaterFilter, filter.InFilter, filter.IsNotNullFilter, filter.IsNullFilter,
  filter.LessEqualsFilter, filter.LessFilter, filter.LikeFilter, filter.NeverFilter,
  filter.NotEqualsFilter, filter.NotFilter, filter.OrFilter, filter.PresentFilter,
  filter.RegexFilter, filter.XorFilter
].map(type => [type.prototype, 'filter.' + type.name]))

// Only the top-level extractor has access to the entry. A KeyExtractor's
// delegate and chain steps operate on materialized values.
function exact<T extends extractor.ValueExtractor> (value: unknown, type: { prototype: T, name: string }): value is T {
  return value instanceof extractor.ValueExtractor && Object.getPrototypeOf(value) === type.prototype &&
    value['@class'] === 'extractor.' + type.name
}

function propertyStep (step: unknown, methods: boolean): boolean {
  if (exact(step, extractor.IdentityExtractor)) return true
  if (!exact(step, extractor.UniversalExtractor)) return false
  const args = step['params']
  if (args != null && (!Array.isArray(args) || args.length !== 0)) return false
  const name = step['name']
  if (typeof name !== 'string') return false
  const property = methods && name.endsWith('()') ? name.slice(0, -2) : name
  return property.trim().length > 0 && !property.includes('(') && !(methods && property.includes(')'))
}

/** @internal Projections operate on materialized values. Only a predicate
 * can access the key or the binary entry. */
export function validateValueExtractor (value: extractor.ValueExtractor, usage: 'view' | 'projection'): void {
  const steps = exact(value, extractor.ChainedExtractor) ? value.extractors : [value]
  if (!Array.isArray(steps) || !steps.length) throw new TypeError('Empty ' + usage + ' extractor chain')
  for (const step of steps) {
    if (!propertyStep(step, usage === 'projection')) throw new TypeError('Unsupported ' + usage + ' extractor')
  }
}

function validateExtractor (value: extractor.ValueExtractor): void {
  if (exact(value, extractor.PofExtractor)) return // POF only, rejected by toJSON on JSON caches
  validateValueExtractor(exact(value, extractor.KeyExtractor) ? value.extractor : value, 'view')
}

/** @internal Stateless predicates usable on both query and listener paths. */
export function validateViewPredicate (value: filter.Filter, depth = 0): void {
  if (depth > 64) throw new RangeError('View predicate too deeply nested')
  if (!(value instanceof filter.Filter) || !predicates.has(Object.getPrototypeOf(value)) ||
      predicates.get(Object.getPrototypeOf(value)) !== value['@class']) {
    throw new TypeError('Unsupported view predicate')
  }
  if (value instanceof filter.ExtractorFilter) {
    validateExtractor(value['extractor'])
  } else if (value instanceof filter.ArrayFilter) {
    for (const child of value['filters']) validateViewPredicate(child, depth + 1)
  } else if (value instanceof filter.NotFilter) {
    validateViewPredicate(value['filter'], depth + 1)
  }
}

// Check the entire expression before allowing a write. A value predicate
// could admit a mutation that immediately moves the entry outside the view.
export function requireKeyPredicate (predicate: filter.Filter): void {
  validateViewPredicate(predicate)
  function keyOnly (f: filter.Filter): boolean {
    if (f instanceof filter.NotFilter) return keyOnly(f['filter'])
    if (f instanceof filter.ArrayFilter) return f['filters'].every(keyOnly)
    if (f instanceof filter.ExtractorFilter) {
      const e = f['extractor']
      return e instanceof extractor.KeyExtractor || (e instanceof extractor.PofExtractor && e.target === 'key')
    }
    return f instanceof filter.AlwaysFilter || f instanceof filter.NeverFilter
  }
  if (!keyOnly(predicate)) throw new TypeError('Writable views require a key-only predicate')
}

/** @internal Copy validated property names so an application mutation cannot
 * change the extraction between subscription, repair and recovery. */
export class ServerExtraction {
  readonly property: extractor.ValueExtractor

  constructor (source: extractor.ValueExtractor) {
    validateValueExtractor(source, 'view')
    const copy = (step: extractor.ValueExtractor) => step instanceof extractor.UniversalExtractor
      ? new extractor.UniversalExtractor(step['name']) : extractor.IdentityExtractor.INSTANCE
    this.property = source instanceof extractor.ChainedExtractor
      ? new extractor.ChainedExtractor(source.extractors.map(copy)) : copy(source)
  }
}

/** @internal A JSON encoder can substitute a key restriction after the
 * ordinary view predicate checks. Only repair queries add their own key set. */
export function checkViewSelection (format: string, bytes: Uint8Array): void {
  if (format === 'json') {
    const type = JSON.parse(Buffer.from(bytes).toString('utf8', 1))['@class']
    if (type === 'filter.InKeySetFilter' || type === 'util.filter.InKeySetFilter') {
      throw new TypeError('Key restrictions cannot define a view')
    }
  }
}

/** @internal Capture the wire representation once, before the first subscription.
 * Nested comparisons may contain mutable operands and registered portable data. */
export class ViewPredicate extends filter.Filter {
  private readonly bytes: Buffer

  constructor (predicate: filter.Filter, serializer: util.Serializer) {
    validateViewPredicate(predicate)
    super(predicate['@class'])
    this.bytes = serializer.serializeControl?.('filter', predicate) ?? serializer.serialize(predicate)
    checkViewSelection(serializer.format, this.bytes)
  }

  toJSON (): unknown {
    return JSON.parse(this.bytes.toString('utf8', 1), (_name, value, context?: { source?: string }) =>
      typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)
        ? reviveKeyNumber(value, context?.source) : value)
  }

  pof (): PofValue {
    return new PofSerializer().deserialize(this.bytes)
  }
}
