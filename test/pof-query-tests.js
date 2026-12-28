/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { util, filter, Filters, Extractors, Processors } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')
const fixtures = require('./pof/fixtures')
const frames = fixtures('Query', 'ec1006fe5dc1425f7457ea040085799e07d99cdbef852485fd765926b442f746')
const context = new PofContext()
const factory = new util.RequestFactory('query', '', context)
const self = Extractors.identity()
const multi = Extractors.multi('owner,balance')
const keys = f => factory.keySet(f).getFilter_asU8()
const extract = x => factory.invoke('k', Processors.extract(x)).getProcessor_asU8()

describe('POF query controls', () => {
  it('matches the Java frames and reads an ordered multi-extractor result', () => {
    const values = new Set([0, 1n])
    const queries = {
      contains: Filters.contains(self, 1n),
      containsNull: Filters.contains(self, null),
      containsAll: Filters.containsAll(self, values),
      containsAny: Filters.containsAny(self, values),
      emptyAll: Filters.containsAll(self, new Set()),
      emptyAny: Filters.containsAny(self, new Set()),
      likeDefault: Filters.like(self, 'A%'),
      likeZero: Filters.like(self, 'A%', '0'),
      likeCase: Filters.like(self, 'a%', '\0', true),
      likeEscape: Filters.like(self, 'a!_%', '!', true),
      likeUnicode: Filters.like(self, 'a£_%', '£'),
      likeMax: Filters.like(self, 'a%', '\uffff'),
      likeSmall: Filters.like(self, 'a%', '\x01'),
      regex: Filters.regex(self, 'A.*'),
      nested: Filters.contains(multi, 42n).and(Filters.regex('owner', 'A.*'))
    }
    const projection = context.deserializeResult(frames.projection)
    assert.deepEqual(projection, ['Ada', 3])
    fixtures.checkFrames(frames, {
      ...Object.fromEntries(Object.entries(queries).map(([name, f]) => [name, keys(f)])),
      multi: factory.removeIndex(multi).getExtractor_asU8(),
      extractMulti: extract(multi),
      projection: new PofSerializer().serialize({ type: 'List', value: [
        { type: 'String', value: projection[0] }, { type: 'Integer', value: projection[1] }
      ] })
    })
    assert.deepEqual(keys(Filters.arrayContains(self, 1n)), frames.contains)
    assert.deepEqual(keys(Filters.arrayContainsAll(self, values)), frames.containsAll)
    assert.deepEqual(keys(Filters.arrayContainsAny(self, values)), frames.containsAny)
    assert.deepEqual(factory.invokeAll(Filters.always(), Processors.extract(multi)).getProcessor_asU8(), frames.extractMulti)
  })

  it('omits the default escape and preserves an explicit zero in JSON and POF', () => {
    const json = new util.JSONSerializer()
    for (const like of [Filters.like, (...args) => new filter.LikeFilter(...args)]) {
      for (const escape of [undefined, '\0', '0']) {
        const predicate = like(self, 'A%', escape)
        const wire = json.deserialize(json.serialize(predicate))
        assert.equal(wire.escapeChar, escape === '0' ? '0' : undefined)
        assert.deepEqual(keys(predicate), escape === '0' ? frames.likeZero : frames.likeDefault)
      }
    }
  })

  it('rejects invalid escapes at construction and after mutation in both formats', () => {
    const json = new util.JSONSerializer()
    for (const escape of ['', 'xx', '🥁', '\ud800', '\udfff', null, 0]) {
      assert.throws(() => Filters.like(self, 'a%', escape), /escape/)
      assert.throws(() => new filter.LikeFilter(self, 'a%', escape), /escape/)
      const predicate = Filters.like(self, 'a%')
      predicate.escapeChar = escape
      assert.throws(() => json.serialize(predicate), /escape/)
      assert.throws(() => keys(predicate), /escape/)
    }
  })

  it('rejects invalid POF flags, patterns and character bytes', () => {
    assert.throws(() => keys(Filters.like(self, 'a%', '!', 1)), /ignoreCase/)
    assert.throws(() => keys(Filters.like(self, 5)), /string/)
    assert.throws(() => keys(Filters.regex(self, 5)), /regex/)
    const codec = new PofSerializer()
    for (const hex of ['154dc2', '154dc080', '154df09fa581', '154deda080']) {
      assert.throws(() => codec.deserialize(Buffer.from(hex, 'hex')))
    }
    assert.throws(() => codec.serialize({ type: 'Char', value: 'ab' }), /Char/)
    const unicode = keys(Filters.like(self, '%', '雪'))
    assert.deepEqual(codec.serialize(codec.deserialize(unicode)), unicode)
  })

  it('rejects invalid children and cycles and bounds projection decoding', () => {
    const cyclic = Extractors.multi([self])
    cyclic.extractors.push(cyclic)
    assert.throws(() => extract(cyclic), /Cyclic/)
    assert.throws(() => extract(Extractors.multi([])), /Empty/)
    assert.throws(() => extract(Extractors.multi([Extractors.extract('substring', [2])])), /Unsupported/)
    assert.throws(() => keys(Filters.containsAny(self, new Set([{}]))), /Unregistered/)
    assert.throws(() => context.deserializeResult(Buffer.from('1555024101', 'hex')), /Truncated/)
    assert.deepEqual(context.deserialize(frames.projection), ['Ada', 3])
    const array = Buffer.from('15570164', 'hex')
    assert.deepEqual(context.deserialize(array).values, [null])
    assert.deepEqual(context.deserializeResult(array), [null])
    assert.throws(() => context.deserialize(array.subarray(0, -1)), /Truncated/)
    const out = context.deserializeResult(Buffer.from('155504420041004a0064', 'hex'))
    assert.deepEqual(out, [0n, 0, false, null])
  })
})
