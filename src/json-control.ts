/*
 * Copyright (c) 2026, 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
import type { ControlKind } from './pof-controls'
import { validEventMask, validEventOrigin } from './event-mask'

type Kind = Exclude<ControlKind, 'recordFilter'> | 'transformer' | 'updater' | 'manipulator'
type Pending = { value: unknown, kind: Kind, depth: number, eventPredicate?: boolean }
const roles = new Set(['filter', 'processor', 'extractor', 'aggregator', 'comparator', 'transformer', 'updater', 'manipulator'])
const eventFilters = new Set([
  'filter.MapEventFilter', 'filter.CacheEventFilter', 'filter.ValueChangeEventFilter', 'filter.MapEventTransformerFilter'
])
// These controls can contain a ConditionalExtractor with its own entry predicate.
// Do not follow similarly named fields in custom controls or application data.
const withExtractor = new Set([
  'filter.EqualsFilter', 'filter.NotEqualsFilter', 'filter.GreaterFilter', 'filter.GreaterEqualsFilter',
  'filter.LessFilter', 'filter.LessEqualsFilter', 'filter.IsNullFilter', 'filter.IsNotNullFilter',
  'filter.InFilter', 'filter.ContainsFilter', 'filter.ContainsAllFilter', 'filter.ContainsAnyFilter',
  'filter.LikeFilter', 'filter.RegexFilter', 'filter.PredicateFilter',
  'aggregator.BigDecimalSum', 'aggregator.BigDecimalAverage', 'aggregator.BigDecimalMin', 'aggregator.BigDecimalMax',
  'aggregator.ComparableMin', 'aggregator.ComparableMax', 'aggregator.TopNAggregator', 'aggregator.GroupAggregator',
  'aggregator.DistinctValues', 'aggregator.ReducerAggregator'
])

// Both request validation and reply planning use the final alias, including
// application encoders that produce a known built-in aggregator.
export function primitiveAggregateType (type: string): 'Long' | 'Double' | undefined {
  switch (type) {
    case 'aggregator.LongMin':
    case 'aggregator.LongMax':
    case 'aggregator.LongSum': return 'Long'
    case 'aggregator.DoubleMin':
    case 'aggregator.DoubleMax':
    case 'aggregator.DoubleSum':
    case 'aggregator.DoubleAverage': return 'Double'
    default: return undefined
  }
}

function numericOperand (value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value)
  if (!value || typeof value !== 'object') return false
  const tagged = value as Record<string, unknown>
  const type = tagged['@class']
  if (typeof type !== 'string' || !type.trim()) return false
  // Registered application numbers have their own encodings. Only interpret
  // the built-in tags and exclude known controls from the operand position.
  if (type !== 'math.BigInt' && type !== 'math.BigDec') {
    return !roles.has(categoryOf(type.replace(/^util\./, ''), 'processor'))
  }
  if (typeof tagged.value !== 'string') return false
  return type === 'math.BigInt' ? /^[+-]?\d+$/.test(tagged.value)
    : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(tagged.value)
}

// The Java package prefix alone cannot distinguish an extractor from an
// updater. CompositeUpdater implements both ValueUpdater and ValueManipulator.
function categoryOf (type: string, role: Kind): string {
  switch (type) {
    case 'NullEntryProcessor': return 'processor'
    case 'processor.PropertyManipulator': return 'manipulator'
    case 'extractor.CompositeUpdater': return role === 'manipulator' ? role : 'updater'
    case 'extractor.UniversalUpdater':
    case 'extractor.PofUpdater': return 'updater'
    default: return type.split('.')[0]
  }
}

/** @internal Validate the encoded control, after handlers, getters and toJSON. Return the number of embedded write maps. */
export function validateJsonControl (kind: ControlKind, bytes: Buffer, query = false): number {
  const value: unknown = JSON.parse(bytes.subarray(1).toString('utf8'))
  // A comparator is optional in index and ordering definitions.
  if (kind === 'comparator' && value === null) return 0
  let maps = 0
  const pending: Pending[] = [{ value, kind: kind === 'recordFilter' ? 'filter' : kind, depth: 0 }]
  let remaining = 100000
  while (pending.length) {
    const next = pending.pop()!
    if (--remaining < 0 || next.depth >= 64) throw new RangeError('JSON control limit exceeded')
    if (!next.value || typeof next.value !== 'object' || Array.isArray(next.value)) {
      throw new TypeError('Invalid JSON ' + next.kind + ' control')
    }
    const node = next.value as Record<string, unknown>
    if (typeof node['@class'] !== 'string' || !node['@class'].length) {
      throw new TypeError('Invalid JSON ' + next.kind + ' control')
    }
    const type = node['@class'].replace(/^util\./, '')
    if (next.kind !== 'event' && eventFilters.has(type)) {
      throw new TypeError('Listener-only event filter: ' + node['@class'])
    }
    const category = categoryOf(type, next.kind)
    const expected = next.kind === 'event' ? 'filter' : next.kind
    if (roles.has(category) && category !== expected) {
      throw new TypeError('Invalid JSON ' + next.kind + ' control: ' + node['@class'])
    }
    const flag = (field: string) => {
      if (field in node && typeof node[field] !== 'boolean') throw new TypeError('Invalid JSON ' + type + '.' + field)
    }
    const child = (field: string, kind: Kind) => {
      pending.push({ value: node[field], kind, depth: next.depth + 1 })
    }
    const children = (field: string, kind: Kind, empty: boolean, count?: number) => {
      const items = node[field]
      if (!Array.isArray(items) || (!empty && !items.length) || (count !== undefined && items.length !== count)) {
        throw new TypeError('Invalid JSON ' + node['@class'] + '.' + field)
      }
      if (items.length > remaining) throw new RangeError('JSON control limit exceeded')
      for (const value of items) pending.push({ value, kind, depth: next.depth + 1 })
    }
    if (primitiveAggregateType(type)) {
      child('extractor', 'extractor')
      flag('parallel')
      continue
    }
    if (withExtractor.has(type) && node.extractor != null) child('extractor', 'extractor')
    switch (type) {
      case 'processor.ExtractorProcessor':
      case 'filter.ValueChangeEventFilter':
      case 'extractor.KeyExtractor':
      case 'comparator.ExtractorComparator':
        child('extractor', 'extractor')
        break
      case 'extractor.ChainedExtractor':
      case 'extractor.MultiExtractor':
        children('extractors', 'extractor', false)
        break
      case 'extractor.ComparisonValueExtractor':
        children('extractors', 'extractor', false, 2)
        break
      case 'extractor.UniversalExtractor':
      case 'extractor.UniversalUpdater':
        // Literal map properties can contain only spaces.
        if (typeof node.name !== 'string' || !node.name.length) throw new TypeError('Invalid JSON ' + next.kind + ' name')
        break
      case 'processor.PropertyManipulator':
        if (typeof node.name !== 'string' || !node.name.trim()) throw new TypeError('Invalid JSON property name')
        flag('useIsPrefix')
        break
      case 'extractor.CompositeUpdater':
        child('extractor', 'extractor')
        child('updater', 'updater')
        break
      case 'processor.UpdaterProcessor':
        // Java omits a null updater for whole-value replacement. Both
        // children of a supplied CompositeUpdater are still required.
        if (node.updater != null) child('updater', 'updater')
        break
      case 'processor.NumberIncrementor':
      case 'processor.NumberMultiplier': {
        const increment = type === 'processor.NumberIncrementor'
        if (!numericOperand(increment ? node.increment : node.multiplier)) throw new TypeError('Invalid JSON numeric operand')
        flag(increment ? 'postInc' : 'postMultiplication')
        if (node.manipulator != null) child('manipulator', 'manipulator')
        break
      }
      case 'processor.MethodInvocationProcessor':
        if (typeof node.methodName !== 'string' || !node.methodName.trim() ||
            (node.args != null && !Array.isArray(node.args))) throw new TypeError('Invalid JSON method invocation')
        flag('mutator')
        break
      case 'comparator.SafeComparator':
      case 'comparator.InverseComparator':
      case 'aggregator.ComparableMin':
      case 'aggregator.ComparableMax':
      case 'aggregator.TopNAggregator':
        if (node.comparator != null) child('comparator', 'comparator')
        break
      case 'comparator.ChainedComparator':
        children('comparators', 'comparator', false)
        break
      case 'processor.ConditionalPut':
      case 'processor.ConditionalRemove':
        child('filter', 'filter')
        break
      case 'processor.ConditionalProcessor':
        child('filter', 'filter')
        child('processor', 'processor')
        break
      case 'processor.CompositeProcessor':
        children('processors', 'processor', false)
        break
      case 'processor.PriorityProcessor':
        child('processor', 'processor')
        break
      case 'processor.VersionedPut':
        if (node.value == null) throw new TypeError('Missing JSON versioned-write proposal')
        break
      case 'processor.ConditionalPutAll':
      case 'processor.VersionedPutAll': {
        maps++
        const versioned = type === 'processor.VersionedPutAll'
        if (!versioned) child('filter', 'filter')
        const holder = node.entries as { entries?: unknown } | null | undefined
        const rows = holder?.entries
        if (!Array.isArray(rows)) throw new TypeError(versioned ? 'Invalid JSON versioned-write map' : 'Invalid JSON bulk target map')
        if (rows.length > remaining) throw new RangeError('JSON control limit exceeded')
        remaining -= rows.length
        for (const row of rows) {
          if (!row || typeof row !== 'object' || Array.isArray(row) || (versioned && row.value == null)) {
            throw new TypeError(versioned ? 'Missing JSON versioned-write proposal' : 'Invalid JSON bulk target')
          }
        }
        break
      }
      case 'filter.InKeySetFilter':
        if (next.depth !== 0 && !next.eventPredicate) throw new TypeError('Key restriction must be outermost')
        if (!Array.isArray(node.keys)) throw new TypeError('Invalid JSON key set')
        child('filter', 'filter')
        break
      case 'filter.KeyAssociatedFilter':
      case 'filter.PartitionedFilter':
        if (!query || next.depth !== 0) throw new TypeError('Partition restrictions are query-only and must be outermost')
        child('filter', 'filter')
        break
      case 'filter.NotFilter':
      case 'filter.PriorityFilter':
        child('filter', 'filter')
        break
      case 'filter.LimitFilter':
        child('filter', 'filter')
        if (node.comparator != null) child('comparator', 'comparator')
        break
      case 'filter.AllFilter':
      case 'filter.AnyFilter':
        children('filters', 'filter', true)
        break
      case 'filter.AndFilter':
      case 'filter.BetweenFilter':
      case 'filter.OrFilter':
      case 'filter.XorFilter':
        children('filters', 'filter', false, 2)
        break
      case 'filter.MapEventTransformerFilter':
        // The transformer selects events. The event's own predicate selects entries.
        child('filter', 'event')
        child('transformer', 'transformer')
        break
      case 'transformer.ExtractorEventTransformer':
        if (node.extractorOld != null) child('extractorOld', 'extractor')
        if (node.extractorNew != null) child('extractorNew', 'extractor')
        break
      case 'filter.MapEventFilter':
      case 'filter.CacheEventFilter':
        if (!validEventMask(node.mask)) throw new TypeError('Invalid JSON event mask')
        if (type === 'filter.CacheEventFilter' && !validEventOrigin(node.syntheticMask)) {
          throw new TypeError('Invalid JSON event origin')
        }
        if (node.filter != null) pending.push({ value: node.filter, kind: 'filter', depth: next.depth + 1, eventPredicate: true })
        break
      case 'extractor.ConditionalExtractor':
        child('filter', 'filter')
        child('extractor', 'extractor')
        break
      case 'aggregator.CompositeAggregator':
        children('aggregators', 'aggregator', true)
        break
      case 'aggregator.PriorityAggregator':
        child('aggregator', 'aggregator')
        break
      case 'aggregator.GroupAggregator':
        child('aggregator', 'aggregator')
        if (node.filter != null) child('filter', 'filter')
        break
    }
    // Custom controls remain opaque. Application operands are never traversed
    // as controls, even when a stored value happens to contain an @class field.
  }
  return maps
}
