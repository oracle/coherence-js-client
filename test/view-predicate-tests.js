/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { event, extractor, Extractors, filter, Filters } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { fixture, json } = require('./view/fixture')
const fixtures = require('./pof/fixtures')

const self = Extractors.identity()

describe('Continuous view predicates', () => {
  for (const serializer of [json, new PofContext()]) {
    it('keeps the same ' + serializer.format + ' predicate bytes through repairs and recovery', async () => {
      const { cache, selectors, queries, dirty } = fixture(serializer)
      const tags = Filters.containsAll('tags', new Set(['b', 'a']))
      const names = Filters.like('details.name', 'a!_%', '!', true)
      const key = Filters.regex(Extractors.key('region.code'), 'west.*')
      const predicate = Filters.present().and(tags).and(names.or(key))
      const wire = (kind, control) => serializer.serializeControl?.(kind, control) ?? serializer.serialize(control)
      const scan = wire('filter', predicate)
      const repair = wire('filter', predicate.forKeys(new Set(['k'])))
      const masks = [0x14, 0x29].map(mask => wire('event', Filters.event(predicate, mask)))
      cache.read = pass => {
        if (pass === 1 || pass === 3) dirty('k')
        return []
      }
      const view = cache.createView(predicate)
      try {
        tags.value.reverse()
        names.escapeChar = '0'
        key.extractor.extractor.extractors[0].name = 'other'
        await view.whenReady()
        cache.internalEmitter.emit(event.ListenerLifecycleEvent.RESET)
        await view.whenReady()
        assert.deepEqual(selectors.map(f => wire('event', f)), [...masks, ...masks])
        assert.deepEqual(queries.map(f => wire('filter', f)), [scan, repair, scan, repair])
      } finally {
        await view.close()
      }
    })

    it('rejects unsupported ' + serializer.format + ' extractors at any depth before subscribing', async () => {
      const { cache, selectors, queries } = fixture(serializer)
      class Custom extends extractor.UniversalExtractor {}
      const alias = Extractors.extract('field')
      alias['@class'] = 'extractor.IdentityExtractor'
      const cycle = Extractors.chained([])
      cycle.extractors.push(cycle)
      for (const item of [
        new Custom('field'), alias, Extractors.extract(' '), Extractors.extract('size()'),
        new extractor.UniversalExtractor('field', ['arg']), Extractors.multi('a,b'),
        Extractors.key('size()'), Extractors.key(Extractors.multi('a,b')), Extractors.chained([]), cycle,
        Extractors.chained('name.length()'), Extractors.chained([self, Extractors.key()]),
        Extractors.key(Extractors.chained([self, Extractors.pof(1)]))
      ]) {
        const bad = Filters.not(Filters.always().or(Filters.contains(item, 'a')))
        await assert.rejects(cache.view(bad), /view extractor/)
      }
      class CustomFilter extends filter.RegexFilter {}
      await assert.rejects(cache.view(new CustomFilter(self, '.*')), /view predicate/)
      if (serializer === json) {
        await assert.rejects(cache.view(Filters.equal(Extractors.pof(0), 'Ada')), /POF cache/)
      }
      assert.deepEqual([selectors, queries], [[], []])
    })
  }

  it('reuses Java filter frames for both POF masks, the scan and the restricted query', async () => {
    const query = fixtures('Query', 'ec1006fe5dc1425f7457ea040085799e07d99cdbef852485fd765926b442f746')
    const paths = fixtures('Path', 'd37ce5bfa4bd81815dfcf21ca850b33d8d6a5d35e8abcabd1f49aabcce590b09')
    const set = new Set([0, 1n])
    const controls = [
      [Filters.contains(self, 1n), query.contains],
      [Filters.containsAll(self, set), query.containsAll],
      [Filters.containsAny(self, set), query.containsAny],
      [Filters.like(self, 'A%'), query.likeDefault],
      [Filters.like(self, 'A%', '0'), query.likeZero],
      [Filters.regex(self, 'A.*'), query.regex],
      [Filters.equal(Extractors.key(), 1n), paths.keyFilter],
      [Filters.equal(Extractors.pof(1, 'Long').fromKey(), 9007199254740993n), paths.idFilter],
      [Filters.greater(Extractors.pof(1, 'Long'), 41n), paths.balanceFilter]
    ]
    const context = new PofContext()
    for (const [predicate, expected] of controls) {
      const { cache, selectors, queries, dirty } = fixture(context)
      cache.read = pass => {
        if (pass === 1) dirty('k')
        return []
      }
      const view = await cache.bootstrapView(predicate)
      try {
        assert.deepEqual(context.serializeControl('filter', queries[0]), expected)
        assert.deepEqual(context.serializeControl('filter', queries[1]),
          context.serializeControl('filter', predicate.forKeys(new Set(['k']))))
        assert.deepEqual(selectors.map(s => context.serializeControl('event', s)),
          [0x14, 0x29].map(mask => context.serializeControl('event', Filters.event(predicate, mask))))
      } finally {
        await view.close()
      }
    }
  })
})
