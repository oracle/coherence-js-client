/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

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

function validate (value: filter.Filter, depth = 0): void {
  if (depth > 64) throw new RangeError('View predicate too deeply nested')
  if (!(value instanceof filter.Filter) || !predicates.has(Object.getPrototypeOf(value)) ||
      predicates.get(Object.getPrototypeOf(value)) !== value['@class']) {
    throw new TypeError('Unsupported view predicate')
  }
  if (value instanceof filter.ArrayFilter) {
    for (const child of value['filters']) validate(child, depth + 1)
  } else if (value instanceof filter.NotFilter) {
    validate(value['filter'], depth + 1)
  }
}

/** @internal Capture the wire representation once, before the first subscription.
 * Nested comparisons may contain mutable operands and registered portable data. */
export class ViewPredicate extends filter.Filter {
  private readonly bytes: Buffer

  constructor (predicate: filter.Filter, serializer: util.Serializer) {
    validate(predicate)
    super(predicate['@class'])
    this.bytes = serializer.serializeControl?.('filter', predicate) ?? serializer.serialize(predicate)
  }

  toJSON (): unknown {
    return JSON.parse(this.bytes.toString('utf8', 1))
  }

  pof (): PofValue {
    return new PofSerializer().deserialize(this.bytes)
  }
}
