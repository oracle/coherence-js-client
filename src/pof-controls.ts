/*
 * Copyright (c) 2026, 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { aggregator, SimilaritySearch } from './aggregators'
import { BinaryQuantIndex, BitVector, ByteVector, FloatVector } from './vectors'
import { ChainedComparator, ExtractorComparator, InverseComparator, SafeComparator, validateValueComparator } from './comparators'
import { extractor, Extractors } from './extractors'
import { filter } from './filters'
import { defaultPofLimits, extractionTypes, PofSerializer, PofValue } from './pof'
import { processor } from './processors'
import { EventProjection } from './event-projection'
import { CacheEventFilter, ConditionalExtractor, PriorityFilter, PriorityProcessor, SemiLiteEventFilter, ValueChangeEventFilter } from './extend-controls'
import { validEventMask, validEventOrigin } from './event-mask'
import { FrozenOrder, PageFilter } from './query-pager'
import { ViewPredicate } from './view-predicate'

export type ControlKind = 'filter' | 'recordFilter' | 'event' | 'extractor' | 'processor' | 'aggregator' | 'comparator'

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
  [aggregator.ReducerAggregator.prototype, 250],
  [aggregator.LongSumAggregator.prototype, 38],
  [aggregator.LongMinAggregator.prototype, 37],
  [aggregator.LongMaxAggregator.prototype, 36],
  [aggregator.DoubleSumAggregator.prototype, 33],
  [aggregator.DoubleAverageAggregator.prototype, 30],
  [aggregator.DoubleMinAggregator.prototype, 32],
  [aggregator.DoubleMaxAggregator.prototype, 31],
  [aggregator.ComparableMinAggregator.prototype, 25],
  [aggregator.ComparableMaxAggregator.prototype, 24]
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

function navigator (path: readonly number[]): PofValue {
  return control(140, { type: 'int[]', value: path.slice() })
}

function binaryExtractor (value: extractor.PofExtractor): PofValue {
  const result = control(58, { type: 'Integer', value: value.target === 'key' ? 1 : 0 }, navigator(value.path))
  if (value.type !== undefined) {
    // PofExtractor.writeExternal stores the type ID relative to T_UNKNOWN (-65).
    result.fields.push([2, { type: 'Long', value: BigInt(extractionTypes[value.type] + 65) }])
  }
  return result
}

function flag (value: unknown): boolean {
  if (typeof value !== 'boolean') throw new TypeError('Expected boolean POF processor option')
  return value
}

// Primitive flags omit false. ConditionalRemove instead uses a boxed Boolean.
function withFlags (id: number, values: PofValue[], ...flags: unknown[]): PofValue {
  const result = control(id, ...values)
  flags.forEach((enabled, i) => {
    if (flag(enabled)) result.fields.push([values.length + i, { type: 'Compact', value: true }])
  })
  return result
}

function positiveCount (n: number): void {
  if (!Number.isInteger(n) || n < 1 || n > 0x7fffffff) throw new RangeError('Invalid POF vector count')
}

function distanceAlgorithm (search: SimilaritySearch): PofValue {
  const { vector, options: { algorithm = 'cosine' } } = search
  switch (algorithm) {
    case 'cosine': return control(927)
    case 'innerProduct': return control(928)
    case 'l2Squared':
      // oracle/coherence#239. v0 does not negotiate a safe server version.
      if (exact(vector, ByteVector)) throw new TypeError('ByteVector squared L2 is unsafe on CE 15.1.1-0-6')
      return control(929)
    default: throw new TypeError('Unsupported POF distance algorithm')
  }
}

function propertyName (name: unknown): PofValue {
  if (typeof name !== 'string' || !name || /[()]/.test(name)) throw new TypeError('Invalid POF property name')
  return { type: 'String', value: name }
}

/** One traversal per request field. Data operands use the session's own bindings. */
export class PofControls {
  private readonly path = new Set<object>()
  private remaining = defaultPofLimits.maxElements

  constructor (private readonly data: (value: unknown) => PofValue,
               private readonly versioned: (value: unknown) => PofValue,
               private readonly key: (value: unknown) => PofValue) {}

  encode (kind: ControlKind, value: unknown): PofValue {
    switch (kind) {
      case 'filter':
        if (exact(value, filter.KeyAssociatedFilter)) {
          value.validate()
          return this.visit(value, () => control(200, this.predicate(value['filter'], false), this.key(value.hostKey)))
        }
        return this.predicate(value, true)
      case 'recordFilter': return this.predicate(value, false)
      case 'event': return this.eventFilter(value)
      case 'extractor':
        if (exact(value, ConditionalExtractor)) {
          return control(190, this.predicate(value.filter, false), this.extract(value.extractor, false),
            { type: 'Boolean', value: value.forwardIndex }, { type: 'Compact', value: true })
        }
        return exact(value, BinaryQuantIndex) ? this.vectorIndex(value) : this.extract(value)
      case 'processor': return this.process(value)
      case 'aggregator':
        // Only the outer aggregation can return a mode-checked query plan.
        if (exact(value, aggregator.QueryRecorder)) return control(251, { type: 'Integer', value: value.recordType })
        return this.aggregate(value)
      case 'comparator': return this.compare(value)
    }
    throw new TypeError('Unsupported POF ' + kind)
  }

  private compare (value: unknown): PofValue {
    if (exact(value, FrozenOrder)) return value.pof()
    if (exact(value, ExtractorComparator)) return control(44, this.extract(value.extractor, false))
    if (exact(value, ChainedComparator)) {
      return this.visit(value, () => control(40, this.sequence('Object[]', value.comparators, c => this.compare(c))))
    }
    if (exact(value, SafeComparator) || exact(value, InverseComparator)) {
      return this.visit(value, () => {
        const delegate: PofValue = value.comparator === undefined ? { type: 'null' } : this.compare(value.comparator)
        return exact(value, SafeComparator)
          ? withFlags(43, [delegate], value.nullFirst)
          : withFlags(42, [delegate], true)
      })
    }
    throw new TypeError('Unsupported POF comparator')
  }

  private process (value: unknown): PofValue {
    if (exact(value, PriorityProcessor)) return this.visit(value, () => this.priority(value))
    if (exact(value, processor.NullProcessor)) return control(16)
    if (exact(value, processor.PreloadRequest)) return control(98)
    if (exact(value, processor.TouchProcessor)) return control(105)
    if (exact(value, processor.ExtractorProcessor)) return control(95, this.extract(value.extractor))
    if (!(value instanceof processor.EntryProcessor)) throw new TypeError('Unsupported POF processor')
    return this.visit(value, () => this.processorFields(value))
  }

  private processorFields (p: processor.EntryProcessor): PofValue {
    if (exact(p, processor.CompositeProcessor)) {
      if (!p['processors']?.length) throw new TypeError('Empty POF processor sequence')
      return control(90, this.sequence('Object[]', p['processors'], child => this.process(child)))
    }
    if (exact(p, processor.ConditionalProcessor)) return control(91, this.predicate(p['filter']), this.process(p.processor))
    if (exact(p, processor.ConditionalPut)) {
      return withFlags(92, [this.predicate(p['filter']), this.data(p['value'])], p['return'])
    }
    if (exact(p, processor.ConditionalPutAll)) return control(93, this.predicate(p.filter), this.entries(p.entries.entries, this.data))
    if (exact(p, processor.ConditionalRemove)) {
      return control(94, this.predicate(p['filter']), { type: 'Boolean', value: flag(p['return']) })
    }
    if (exact(p, processor.VersionedPut)) return withFlags(101, [this.versioned(p['value'])], p['insert'], p['return'])
    if (exact(p, processor.VersionedPutAll)) {
      return withFlags(102, [this.entries(p['entries'].entries, this.versioned)], p['insert'], p['return'])
    }
    if (exact(p, processor.UpdaterProcessor)) return control(100, this.updater(p['updater']), this.data(p['value']))
    if (exact(p, processor.NumberIncrementor)) return this.numeric(96, p['manipulator'], p['increment'], p['postIncrement'])
    if (exact(p, processor.NumberMultiplier)) return this.numeric(97, p['manipulator'], p['multiplier'], p['postMultiplication'])
    throw new TypeError('Unsupported POF processor')
  }

  private entries (rows: { key: unknown, value: unknown }[], encode: (item: unknown) => PofValue): PofValue {
    if (!Array.isArray(rows)) throw new TypeError('Invalid POF processor map')
    this.remaining -= rows.length * 2
    if (this.remaining < 0) throw new RangeError('Excessive POF element count')
    const keyNode = this.uniqueKeys()
    const entries = rows.map(({ key, value }): [PofValue, PofValue] => [keyNode(key), encode(value)])
    return { type: 'Map', value: entries }
  }

  // Both processor maps and InKeySetFilter can contain distinct JS objects
  // that address a single binary key. Keep the byte budget per control.
  private uniqueKeys (): (key: unknown) => PofValue {
    const seen = new Set<string>()
    const codec = new PofSerializer()
    let remaining = defaultPofLimits.maxBytes
    return key => {
      const node = this.key(key)
      const bytes = codec.serializeRaw(node)
      remaining -= bytes.length
      if (remaining < 0) throw new RangeError('POF byte limit exceeded')
      const id = bytes.toString('base64')
      if (seen.has(id)) throw new TypeError('Duplicate POF wire key')
      seen.add(id)
      return node
    }
  }

  private updater (value: unknown): PofValue {
    if (exact(value, extractor.PofUpdater)) return control(59, navigator(value.path))
    if (exact(value, extractor.CompositeUpdater)) {
      const child = value.getUpdater()
      if (exact(child, extractor.UniversalUpdater) || exact(child, extractor.CompositeUpdater)) {
        return this.visit(value, () => control(51, this.extract(value.getExtractor(), false), this.updater(child)))
      }
    }
    if (exact(value, extractor.UniversalUpdater)) return control(193, propertyName(value['name']))
    throw new TypeError('Unsupported POF updater')
  }

  private manipulator (value: unknown): PofValue {
    if (value === null) return { type: 'null' }
    if (exact(value, extractor.CompositeUpdater)) return this.updater(value)
    if (exact(value, processor.PropertyManipulator)) return withFlags(99, [propertyName(value['name'])], value.useIsPrefix)
    throw new TypeError('Unsupported POF manipulator')
  }

  private numeric (id: number, target: unknown, operand: unknown, post: boolean): PofValue {
    if (typeof operand !== 'number' && typeof operand !== 'bigint') throw new TypeError('Expected numeric POF operand')
    return withFlags(id, [this.manipulator(target), this.data(operand)], post)
  }

  private aggregate (value: unknown): PofValue {
    if (exact(value, SimilaritySearch)) return this.search(value)
    if (exact(value, aggregator.CountAggregator)) return control(28)
    if (!(value instanceof aggregator.EntryAggregator)) throw new TypeError('Unsupported POF aggregator')
    return this.visit(value, () => this.aggregateFields(value))
  }

  private vectorExtractor (target: unknown): PofValue {
    if (typeof target === 'string') {
      if (target.includes(',') || target.split('.').includes('')) throw new TypeError('Expected a single POF vector property')
      target = target.includes('.') ? Extractors.chained(target) : Extractors.extract(target)
    }
    if (exact(target, extractor.ChainedExtractor)) {
      if (!target.extractors.length) throw new TypeError('Empty POF vector path')
      return this.visit(target, () => control(50, this.sequence('Object[]', target.extractors, e => this.vectorExtractor(e))))
    }
    if (exact(target, extractor.IdentityExtractor) || exact(target, extractor.UniversalExtractor)) return this.extract(target)
    throw new TypeError('Expected a single POF vector extractor')
  }

  private vectorIndex (index: BinaryQuantIndex): PofValue {
    const factor = index.oversamplingFactor
    positiveCount(factor)
    // An empty IdentityExtractor leaves the following primitive uncompressed.
    const compact = factor <= 22 && !exact(index.extractor, extractor.IdentityExtractor)
    return control(937, this.vectorExtractor(index.extractor), { type: compact ? 'Compact' : 'Integer', value: factor })
  }

  private search (search: SimilaritySearch): PofValue {
    const { vector, maxResults, target, options: { filter: predicate, bruteForce = false } } = search
    positiveCount(maxResults)
    if (typeof bruteForce !== 'boolean') throw new TypeError('Expected boolean bruteForce')
    if (!exact(vector, FloatVector) && !exact(vector, BitVector) && !exact(vector, ByteVector)) {
      throw new TypeError('Unsupported POF search vector')
    }
    if (exact(vector, BitVector) && !vector.bits.some(b => b !== 0)) throw new TypeError('Empty BitVector query')
    const selection: PofValue = predicate == null ? { type: 'null' } : this.predicate(predicate, false)
    const result = control(925, this.vectorExtractor(target), this.data(vector), distanceAlgorithm(search),
      { type: 'Integer', value: maxResults }, selection)
    // After an empty filter record Java writes even false as an explicit Boolean.
    if (selection.type === 'UserType' && !selection.fields.length) {
      result.fields.push([5, { type: 'Boolean', value: bruteForce }])
    } else if (bruteForce) {
      result.fields.push([5, { type: 'Compact', value: true }])
    }
    return result
  }

  private aggregateFields (value: aggregator.EntryAggregator): PofValue {
    const id = extracting.get(Object.getPrototypeOf(value))
    const parallel: PofValue = { type: 'Boolean', value: false }
    if (id) {
      const result = control(id, parallel, this.extract(value['extractor']))
      if (id === 24 || id === 25) {
        const order = value instanceof aggregator.OrderedExtremum ? value.comparator : undefined
        if (order !== undefined) validateValueComparator(order)
        result.fields.push([2, order === undefined ? { type: 'null' } : this.compare(order)])
      }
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

  private priority (value: aggregator.PriorityAggregator | PriorityProcessor | PriorityFilter): PofValue {
    const aggregate = value instanceof aggregator.PriorityAggregator
    const schedule = aggregate ? value.schedulingPriority : value.options.schedulingPriority
    if (!Number.isInteger(schedule) || schedule < 0 || schedule > 2) throw new RangeError('Invalid POF scheduling priority')
    let id = 39
    let delegate: PofValue
    if (aggregate) {
      delegate = this.aggregate(value['aggregator'])
    } else if (value instanceof PriorityProcessor) {
      id = 103
      delegate = this.process(value.delegate)
    } else {
      id = 87
      delegate = this.predicate(value.filter, false)
    }
    const result = control(id, { type: 'Integer', value: schedule })
    const timeouts = aggregate ? [value.executionTimeoutInMillis, value.requestTimeoutInMillis]
      : [value.options.executionTimeout, value.options.requestTimeout]
    for (const [i, ms] of timeouts.entries()) {
      if (!Number.isSafeInteger(ms) || ms < -1) throw new RangeError('Invalid POF priority timeout')
      if (ms !== 0) result.fields.push([i + 1, ms <= 22 ? { type: 'Compact', value: ms } : { type: 'Long', value: BigInt(ms) }])
    }
    result.fields.push([10, delegate])
    return result
  }

  private eventFilter (value: unknown): PofValue {
    if (exact(value, ValueChangeEventFilter)) return control(85, this.extract(value.extractor, false))
    if (exact(value, SemiLiteEventFilter)) {
      return control(88, this.eventFilter(new filter.MapEventFilter(value.mask, value.filter!)), control(120))
    }
    if (exact(value, CacheEventFilter)) {
      const { mask, syntheticMask, filter: predicate } = value
      if (!validEventMask(mask)) throw new TypeError('Invalid POF event mask')
      if (!validEventOrigin(syntheticMask)) throw new TypeError('Invalid POF event origin')
      const child = this.predicate(predicate, false)
      const result = control(203, { type: 'Integer', value: mask }, child)
      const explicit = child.type === 'UserType' && !child.fields.length
      result.fields.push([10, { type: explicit ? 'Integer' : 'Compact', value: syntheticMask }])
      return result
    }
    if (exact(value, EventProjection)) {
      // Java writes a boxed Boolean when old and new use the same extractor.
      const transformer = control(121, { type: 'Boolean', value: true }, this.extract(value.transformer.extractorNew, false))
      return control(88, this.eventFilter(value.filter), transformer)
    }
    if (!exact(value, filter.MapEventFilter)) throw new TypeError('Unsupported POF event filter')
    const { mask, filter: predicate } = value
    if (!validEventMask(mask)) throw new TypeError('Invalid POF event mask')
    return control(79, { type: 'Integer', value: mask }, predicate == null ? { type: 'null' } : this.predicate(predicate, true))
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

  private sequence (type: 'List' | 'Object[]', items: unknown, encode: (item: unknown, index: number) => PofValue): PofValue {
    if (!Array.isArray(items)) throw new TypeError('Invalid POF control operands')
    this.remaining -= items.length
    if (this.remaining < 0) throw new RangeError('Excessive POF element count')
    return { type, value: Array.from(items, encode) }
  }

  private extract (value: unknown, entry = true): PofValue {
    if (entry && exact(value, extractor.PofExtractor)) return binaryExtractor(value)
    if (entry && exact(value, extractor.KeyExtractor)) {
      return this.visit(value, () => control(53, this.extract(value.extractor, false)))
    }
    if (exact(value, extractor.IdentityExtractor)) return control(52)
    if (exact(value, extractor.UniversalExtractor)) {
      const name = value['name']
      if (typeof name === 'string' && name.length && !value['params']?.length) {
        return control(192, { type: 'String', value: name })
      }
    }
    if (exact(value, extractor.ChainedExtractor) || exact(value, extractor.MultiExtractor)) {
      return this.compositeExtractor(value, entry)
    }
    throw new TypeError('Unsupported POF extractor')
  }

  private compositeExtractor (value: extractor.ChainedExtractor | extractor.MultiExtractor, entry: boolean): PofValue {
    if (!value.extractors?.length) throw new TypeError('Empty POF extractor')
    // MultiExtractor delegates each field to the entry. A chain only passes
    // the original entry to its first step.
    const multi = exact(value, extractor.MultiExtractor)
    return this.visit(value, () => control(multi ? 54 : 50, this.sequence('Object[]', value.extractors,
      (x, index) => this.extract(x, entry && (multi || index === 0)))))
  }

  private pageFilter (value: PageFilter): PofValue {
    const integer = (n: number): PofValue => ({ type: n <= 22 ? 'Compact' : 'Integer', value: n })
    const result = control(78, value.filter.pof(), integer(value.pageSize))
    if (value.page) result.fields.push([2, integer(value.page)])
    result.fields.push([3, value.comparator?.pof() ?? { type: 'null' }], [4, { type: 'null' }], [5, { type: 'null' }])
    return result
  }

  private predicate (value: unknown, allowKeySet = false): PofValue {
    if (exact(value, PriorityFilter)) return this.visit(value, () => this.priority(value))
    if (exact(value, PageFilter)) return this.pageFilter(value)
    if (exact(value, ViewPredicate)) return value.pof()
    if (exact(value, filter.AlwaysFilter)) return control(61)
    if (exact(value, filter.NeverFilter)) return control(80)
    if (exact(value, filter.PresentFilter)) return control(84)
    if (exact(value, filter.NotFilter)) return this.visit(value, () => control(82, this.predicate(value['filter'])))
    if (exact(value, filter.InKeySetFilter)) {
      if (!allowKeySet || !(value.keys instanceof Set) || value.keys.size > this.remaining || value.keys.has(null)) {
        throw new TypeError('Invalid POF key set')
      }
      return this.visit(value, () => control(72, this.predicate(value['filter']), this.sequence('List', [...value.keys], this.uniqueKeys())))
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
    filter.LikeFilter.validateEscape(escapeChar)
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
