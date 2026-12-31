/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
import type { ControlKind } from './pof-controls'

type Kind = Exclude<ControlKind, 'recordFilter' | 'event'>
type Pending = { value: unknown, kind: Kind, depth: number }

/** @internal Validate the encoded control, after handlers, getters and toJSON. */
export function validateJsonControl (kind: ControlKind, bytes: Buffer): void {
  const value: unknown = JSON.parse(bytes.subarray(1).toString('utf8'))
  // A comparator is optional in index and ordering definitions.
  if (kind === 'comparator' && value === null) return
  const pending: Pending[] = [{ value, kind: kind === 'event' || kind === 'recordFilter' ? 'filter' : kind, depth: 0 }]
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
    const category = type === 'NullEntryProcessor' ? 'processor' : type.split('.')[0]
    if (['filter', 'processor', 'extractor', 'aggregator', 'comparator'].includes(category) && category !== next.kind) {
      throw new TypeError('Invalid JSON ' + next.kind + ' control: ' + node['@class'])
    }
    if (next.kind === 'extractor' && ['extractor.UniversalUpdater', 'extractor.CompositeUpdater', 'extractor.PofUpdater'].includes(type)) {
      throw new TypeError('Invalid JSON extractor control: ' + node['@class'])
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
    switch (type) {
      case 'processor.ExtractorProcessor':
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
        if (typeof node.name !== 'string' || !node.name.length) throw new TypeError('Invalid JSON extractor name')
        break
      case 'comparator.SafeComparator':
      case 'comparator.InverseComparator':
        if (node.comparator != null) child('comparator', 'comparator')
        break
      case 'comparator.ChainedComparator':
        children('comparators', 'comparator', false)
        break
      case 'processor.ConditionalPut':
      case 'processor.ConditionalPutAll':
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
      case 'processor.VersionedPutAll': {
        const holder = node.entries as { entries?: unknown } | null | undefined
        const rows = holder?.entries
        if (!Array.isArray(rows)) throw new TypeError('Invalid JSON versioned-write map')
        if (rows.length > remaining) throw new RangeError('JSON control limit exceeded')
        remaining -= rows.length
        for (const row of rows) {
          if (!row || typeof row !== 'object' || Array.isArray(row) || row.value == null) {
            throw new TypeError('Missing JSON versioned-write proposal')
          }
        }
        break
      }
      case 'filter.NotFilter':
      case 'filter.InKeySetFilter':
      case 'filter.KeyAssociatedFilter':
      case 'filter.PriorityFilter':
      case 'filter.LimitFilter':
      case 'filter.MapEventTransformerFilter':
        child('filter', 'filter')
        break
      case 'filter.AllFilter':
      case 'filter.AnyFilter':
        children('filters', 'filter', true)
        break
      case 'filter.AndFilter':
      case 'filter.OrFilter':
      case 'filter.XorFilter':
        children('filters', 'filter', false, 2)
        break
      case 'filter.MapEventFilter':
      case 'filter.CacheEventFilter':
        if (node.filter != null) child('filter', 'filter')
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
}
