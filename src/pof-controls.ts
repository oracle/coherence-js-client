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
  [filter.EqualsFilter.prototype, 68],
  [filter.GreaterEqualsFilter.prototype, 69],
  [filter.GreaterFilter.prototype, 70],
  [filter.InFilter.prototype, 71],
  [filter.IsNotNullFilter.prototype, 73],
  [filter.IsNullFilter.prototype, 74],
  [filter.LessEqualsFilter.prototype, 75],
  [filter.LessFilter.prototype, 76],
  [filter.NotEqualsFilter.prototype, 81]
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

function control (typeId: number, ...values: PofValue[]): PofValue {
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
      case 'aggregator':
        if (exact(value, aggregator.CountAggregator)) return control(28)
        break
      case 'comparator':
        if (exact(value, SafeComparator) && typeof value.nullFirst === 'boolean') {
          const natural: PofValue = { type: 'null' }
          return value.nullFirst ? control(43, natural, { type: 'Compact', value: true }) : control(43, natural)
        }
    }
    throw new TypeError('Unsupported POF ' + kind)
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
    if (exact(value, extractor.ChainedExtractor)) {
      return this.visit(value, () => control(50, this.sequence('Object[]', value.extractors, x => this.extract(x))))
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
    if (value instanceof filter.ComparisonFilter) return this.comparison(value)
    if (value instanceof filter.ArrayFilter) {
      const id = composites.get(Object.getPrototypeOf(value))
      if (id) return this.visit(value, () => control(id, this.sequence('Object[]', value['filters'], f => this.predicate(f))))
    }
    throw new TypeError('Unsupported POF filter')
  }

  private comparison (value: filter.ComparisonFilter): PofValue {
    const id = comparisons.get(Object.getPrototypeOf(value))
    if (!id) throw new TypeError('Unsupported POF comparison filter')
    // writeObject preserves boxed values, even zero, false, small Longs and null.
    const operand = exact(value, filter.InFilter)
      ? this.sequence('List', value['value'], this.data)
      : this.data(value['value'])
    return control(id, this.extract(value['extractor']), operand)
  }
}
