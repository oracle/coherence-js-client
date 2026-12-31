/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { util, filter, Filters: F, Extractors: E, processor, Processors: P, aggregator, Aggregators: A } = require('../lib')
const { PofContext } = require('../lib/pof-context')

for (const codec of [new util.JSONSerializer(), new PofContext()]) {
  describe(codec.format + ' control array reuse', () => {
    for (const Type of [filter.AllFilter, filter.AnyFilter]) {
      it('preserves ' + Type.name + ' guards when callers reuse the input', () => {
        const match = F.equal(E.identity(), 7)
        const parts = [match]
        const guard = new Type(parts)
        const put = P.conditionalPut(guard, 99)
        parts[0] = F.always()
        const sibling = new Type(parts)
        parts.length = 0
        const empty = new Type(parts)
        parts.push(F.never())

        const bytes = value => codec.serializeControl('processor', value)
        assert.deepEqual(bytes(put), bytes(P.conditionalPut(new Type([match]), 99)))
        assert.deepEqual(sibling.filters, [F.always()])
        assert.deepEqual(codec.serializeControl('filter', empty), codec.serializeControl('filter', new Type([])))
        assert.equal(guard.filters[0], match)
      })
    }

    it('leaves malformed lists for validation instead of turning them into empty guards', () => {
      for (const input of [null, undefined, {}, { length: 0 }]) {
        const write = P.conditionalPut(new filter.AllFilter(input), 99)
        assert.throws(() => codec.serializeControl('processor', write), /JSON|POF/)
      }
    })

    for (const make of [E.chained, E.multi]) {
      it('keeps the original ' + make.name + ' extractor sequence', () => {
        const fields = [E.extract('child'), E.extract('score')]
        const original = fields.slice()
        const control = make(fields)
        fields.reverse()
        fields.push(E.identity())
        const bytes = value => codec.serializeControl('extractor', value)
        assert.deepEqual(bytes(control), bytes(make(original)))
        assert.equal(control.extractors[0], original[0])
      })
    }

    it('keeps composite aggregator positions while sharing their children', () => {
      const count = A.count(), max = A.max(E.identity())
      const steps = [count, max]
      const composite = new aggregator.CompositeAggregator(steps)
      steps.splice(0, 2, A.min(E.identity()))
      const bytes = value => codec.serializeControl('aggregator', value)
      assert.deepEqual(bytes(composite), bytes(count.andThen(max)))
      assert.equal(composite.aggregators[1], max)
    })
  })
}

describe('JSON control argument lists', () => {
  const codec = new util.JSONSerializer()
  for (const [kind, name, field, make] of [
    ['extractor', 'universal extractor', 'params', args => E.extract('get', args)],
    ['processor', 'method invocation', 'args', args => new processor.MethodInvocationProcessor('set', true, args)],
    ['processor', 'script processor', 'args', args => new processor.ScriptProcessor('js', 'put', args)],
    ['aggregator', 'script aggregator', 'args', args => A.script('js', 'sum', args)]
  ]) {
    it('copies the ' + name + ' argument list without copying data', () => {
      const data = [7]
      const args = [data, null, 0, false, '']
      const control = make(args)
      args.length = 0
      const empty = make(args)
      args.push(42)
      data.push(31)
      const bytes = value => codec.serializeControl(kind, value)
      assert.deepEqual(bytes(control), bytes(make([data, null, 0, false, ''])))
      assert.equal(control[field][0], data)
      assert.deepEqual(bytes(empty), bytes(make([])))
    })
  }
})
