/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { aggregator } from './aggregators'
import { SafeComparator } from './comparators'
import { extractor } from './extractors'
import { filter } from './filters'
import { defaultPofLimits, PofValue } from './pof'
import { processor } from './processors'
import { ViewPredicate } from './view-predicate'

export type ControlKind = 'filter' | 'event' | 'extractor' | 'processor' | 'aggregator' | 'comparator'

// coherence-pof-config.xml and each Java PortableObject.writeExternal define
// the wire types. Match concrete prototypes so subclasses cannot silently lose
// state, and JSON aliases or registered data classes cannot select a control.
const comparisons = new Map<object, number>([
  [filter.ContainsAllFilter.prototype, 65],
  [filter.ContainsAnyFilter.prototype, 66],
  [filter.ContainsFilter.prototype, 67],
  [filter.EqualsFilter.prototype, 68],
  [filter.GreaterEqualsFilter.prototype, 69],
  [filter.GreaterFilter.prototype, 70],
  [filter.InFilter.prototype, 71],
  [filter.IsNotNullFilter.prototype, 73],
  [filter.IsNullFilter.prototype, 74],
  [filter.LessEqualsFilter.prototype, 75],
  [filter.LessFilter.prototype, 76],
  [filter.NotEqualsFilter.prototype, 81],
  [filter.RegexFilter.prototype, 201]
])
const extracting = new Map<object, number>([
  [aggregator.AverageAggregator.prototype, 20],
  [aggregator.SumAggregator.prototype, 23],
  [aggregator.MaxAggregator.prototype, 24],
  [aggregator.MinAggregator.prototype, 25],
  [aggregator.DistinctValuesAggregator.prototype, 29],
  [aggregator.ReducerAggregator.prototype, 250]
])
const composites = new Map<object, number>([
  [filter.AllFilter.prototype, 60],
  [filter.AndFilter.prototype, 62],
  [filter.AnyFilter.prototype, 63],
  [filter.BetweenFilter.prototype, 64],
  [filter.OrFilter.prototype, 83],
  [filter.XorFilter.prototype, 86]
])

function exact<T extends object> (value: unknown, cls: { prototype: T }): value is T {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === cls.prototype
}

function control (typeId: number, ...values: PofValue[]): Extract<PofValue, { type: 'UserType' }> {
  return { type: 'UserType', typeId, version: 0, fields: values.map((value, i) => [i, value]) }
}

/** One traversal per request field. Data operands use the session's own bindings. */
export class PofControls {
  private readonly path = new Set<object>()
  private remaining = defaultPofLimits.maxElements

  constructor (private readonly data: (value: unknown) => PofValue) {}

  encode (kind: ControlKind, value: unknown): PofValue {
    switch (kind) {
      case 'filter': return this.predicate(value)
      case 'event': return this.eventFilter(value)
      case 'extractor': return this.extract(value)
      case 'processor':
        if (exact(value, processor.ExtractorProcessor)) return control(95, this.extract(value.extractor))
        break
      case 'aggregator': return this.aggregate(value)
      case 'comparator':
        if (exact(value, SafeComparator) && typeof value.nullFirst === 'boolean') {
          const natural: PofValue = { type: 'null' }
          return value.nullFirst ? control(43, natural, { type: 'Compact', value: true }) : control(43, natural)
        }
    }
    throw new TypeError('Unsupported POF ' + kind)
  }

  private aggregate (value: unknown): PofValue {
    if (exact(value, aggregator.CountAggregator)) return control(28)
    if (!(value instanceof aggregator.EntryAggregator)) throw new TypeError('Unsupported POF aggregator')
    return this.visit(value, () => this.aggregateFields(value))
  }

  private aggregateFields (value: aggregator.EntryAggregator): PofValue {
    const id = extracting.get(Object.getPrototypeOf(value))
    const parallel: PofValue = { type: 'Boolean', value: false }
    if (id) {
      const result = control(id, parallel, this.extract(value['extractor']))
      if (id === 24 || id === 25) result.fields.push([2, { type: 'null' }])
      return result
    }
    if (exact(value, aggregator.TopAggregator)) return this.top(value, parallel)
    if (exact(value, aggregator.PriorityAggregator)) return this.priority(value)
    if (exact(value, aggregator.CompositeAggregator)) {
      if (!value.aggregators?.length) throw new TypeError('Empty POF composite aggregator')
      return control(26, this.sequence('Object[]', value.aggregators, a => this.aggregate(a)))
    }
    if (exact(value, aggregator.GroupAggregator)) {
      const key = value['extractor']
      if (exact(key, extractor.MultiExtractor)) throw new TypeError('Unsupported POF group key')
      const having = value['filter']
      return control(34, this.extract(key), this.aggregate(value['aggregator']),
        having == null ? { type: 'null' } : this.predicate(having))
    }
    throw new TypeError('Unsupported POF aggregator')
  }

  private top (value: aggregator.TopAggregator, parallel: PofValue): PofValue {
    const n = value['results']
    if (!Number.isInteger(n) || n < 1 || n > 0x7fffffff) throw new RangeError('Invalid POF top count')
    const order = value['comparator']
    let comparator: PofValue
    if (order === undefined) {
      comparator = this.encode('comparator', new SafeComparator())
    } else {
      if (!exact(order, aggregator.AggregatorComparator)) throw new TypeError('Unsupported POF top comparator')
      const delegate = control(44, this.extract(order.comparator.extractor))
      comparator = control(order.inverse ? 42 : 43, delegate, { type: 'Compact', value: true })
    }
    return control(252, parallel, this.extract(value['extractor']), comparator,
      { type: n <= 22 ? 'Compact' : 'Integer', value: n })
  }

  private priority (value: aggregator.PriorityAggregator): PofValue {
    const schedule = value.schedulingPriority
    if (!Number.isInteger(schedule) || schedule < 0 || schedule > 2) throw new RangeError('Invalid POF scheduling priority')
    const result = control(39, { type: 'Integer', value: schedule })
    const timeouts = [value.executionTimeoutInMillis, value.requestTimeoutInMillis]
    for (const [i, ms] of timeouts.entries()) {
      if (!Number.isSafeInteger(ms) || ms < -1) throw new RangeError('Invalid POF priority timeout')
      if (ms !== 0) result.fields.push([i + 1, ms <= 22 ? { type: 'Compact', value: ms } : { type: 'Long', value: BigInt(ms) }])
    }
    result.fields.push([10, this.aggregate(value['aggregator'])])
    return result
  }

  private eventFilter (value: unknown): PofValue {
    if (!exact(value, filter.MapEventFilter)) throw new TypeError('Unsupported POF event filter')
    const { mask, filter: predicate } = value
    if (!Number.isInteger(mask) || mask <= 0 || mask > 0x3f) throw new TypeError('Invalid POF event mask')
    return control(79, { type: 'Integer', value: mask }, predicate == null ? { type: 'null' } : this.predicate(predicate))
  }

  private visit (value: object, encode: () => PofValue): PofValue {
    if (this.path.has(value)) throw new TypeError('Cyclic POF control')
    if (this.path.size >= defaultPofLimits.maxDepth) throw new RangeError('POF nesting limit exceeded')
    if (--this.remaining < 0) throw new RangeError('Excessive POF element count')
    this.path.add(value)
    const result = encode()
    this.path.delete(value)
    return result
  }

  private sequence (type: 'List' | 'Object[]', items: unknown, encode: (item: unknown) => PofValue): PofValue {
    if (!Array.isArray(items)) throw new TypeError('Invalid POF control operands')
    this.remaining -= items.length
    if (this.remaining < 0) throw new RangeError('Excessive POF element count')
    return { type, value: Array.from(items, encode) }
  }

  private extract (value: unknown): PofValue {
    if (exact(value, extractor.IdentityExtractor)) return control(52)
    if (exact(value, extractor.UniversalExtractor)) {
      const name = value['name']
      if (typeof name === 'string' && name.length && !value['params']?.length) {
        return control(192, { type: 'String', value: name })
      }
    }
    if (exact(value, extractor.ChainedExtractor) || exact(value, extractor.MultiExtractor)) {
      const id = exact(value, extractor.MultiExtractor) ? 54 : 50
      if (!value.extractors?.length) throw new TypeError('Empty POF extractor')
      return this.visit(value, () => control(id, this.sequence('Object[]', value.extractors, x => this.extract(x))))
    }
    throw new TypeError('Unsupported POF extractor')
  }

  private predicate (value: unknown): PofValue {
    if (exact(value, ViewPredicate)) return value.pof()
    if (exact(value, filter.AlwaysFilter)) return control(61)
    if (exact(value, filter.NeverFilter)) return control(80)
    if (exact(value, filter.PresentFilter)) return control(84)
    if (exact(value, filter.NotFilter)) return this.visit(value, () => control(82, this.predicate(value['filter'])))
    if (exact(value, filter.InKeySetFilter)) {
      if (!(value.keys instanceof Set) || value.keys.size > this.remaining || value.keys.has(null)) {
        throw new TypeError('Invalid POF key set')
      }
      return this.visit(value, () => control(72, this.predicate(value['filter']), this.sequence('List', [...value.keys], this.data)))
    }
    if (exact(value, filter.LikeFilter)) return this.like(value)
    if (value instanceof filter.ComparisonFilter) return this.comparison(value)
    if (value instanceof filter.ArrayFilter) {
      const id = composites.get(Object.getPrototypeOf(value))
      if (id) return this.visit(value, () => control(id, this.sequence('Object[]', value['filters'], f => this.predicate(f))))
    }
    throw new TypeError('Unsupported POF filter')
  }

  private like (value: filter.LikeFilter): PofValue {
    const { escapeChar, ignoreCase } = value
    if (typeof escapeChar !== 'string' || escapeChar.length !== 1 || /[\uD800-\uDFFF]/u.test(escapeChar)) {
      throw new TypeError('Invalid POF LIKE escape character')
    }
    if (typeof ignoreCase !== 'boolean') throw new TypeError('Expected boolean POF LIKE ignoreCase')
    const result = control(77, this.extract(value['extractor']), { type: 'String', value: value['value'] })
    if (ignoreCase) result.fields.push([2, { type: 'Compact', value: true }])
    // Java writeChar omits NUL and encodes U+FFFF with the compact -1 constant.
    const code = escapeChar === '\uffff' ? -1 : escapeChar.codePointAt(0)!
    if (code !== 0) {
      result.fields.push([3, code <= 22 ? { type: 'Compact', value: code } : { type: 'Char', value: escapeChar }])
    }
    return result
  }

  private comparison (value: filter.ComparisonFilter): PofValue {
    const id = comparisons.get(Object.getPrototypeOf(value))
    if (!id) throw new TypeError('Unsupported POF comparison filter')
    // writeObject preserves boxed values, even zero, false, small Longs and null.
    if (exact(value, filter.RegexFilter) && typeof value['value'] !== 'string') throw new TypeError('Expected POF regex string')
    const operand = exact(value, filter.InFilter) || exact(value, filter.ContainsAllFilter) || exact(value, filter.ContainsAnyFilter)
      ? this.sequence('List', value['value'], this.data)
      : this.data(value['value'])
    return control(id, this.extract(value['extractor']), operand)
  }
}
