/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { describe, it } = require('mocha')
const { Processors: P, extractor, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')

function normalize (value) {
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([k, v]) => (k !== 'target' || v !== 0) && (k !== 'manipulator' || v !== null))
      .map(([k, v]) => [k, k === '@class' ? v.replace(/^util\./, '') : normalize(v)]))
  }
  return value
}
const literal = () => new extractor.CompositeUpdater(new extractor.UniversalExtractor('child.n'), new extractor.UniversalUpdater('child.n'))
const controls = () => ({
  increment: P.increment('child.n', 1), incrementOld: P.increment('child.n', 1, true),
  multiply: P.multiply('child.n', 3), multiplyOld: P.multiply('child.n', 3, true),
  deepIncrement: P.increment('child.inner.n', 2), deepMultiplyOld: P.multiply('child.inner.n', 2, true),
  literal: P.increment(literal(), 1), simple: P.multiply('n', 3), wholeOld: P.increment(null, 1, true)
})

describe('Nested numeric processors', () => {
  for (const [format, codec, column] of [['json', new util.JSONSerializer(), 1], ['pof', new PofContext(), 2]]) {
    it(`matches Java nested, literal, flat and whole-value controls on ${format}`, () => {
      const rows = readFileSync(join(__dirname, 'pof/NestedNumericFixtures.tsv'), 'utf8').trim().split('\n').map(s => s.split('\t'))
      assert.deepEqual(rows.map(r => r[0]), Object.keys(controls()))
      const factory = new util.RequestFactory('nested', '', codec)
      for (const row of rows) for (const send of [p => factory.invoke('one', p), p => factory.invokeAll(['one'], p)]) {
        const actual = Buffer.from(send(controls()[row[0]]).getProcessor_asU8())
        const expected = Buffer.from(row[column], 'hex')
        if (format === 'json') assert.deepEqual(normalize(JSON.parse(actual.subarray(1))), normalize(JSON.parse(expected.subarray(1))), row[0])
        else assert.deepEqual(actual, expected, row[0])
      }
    })
    it(`keeps fluent old/new results and zero operands on ${format}`, () => {
      for (const create of [P.increment, P.multiply]) {
        const bytes = p => codec.serializeControl('processor', p)
        assert.deepEqual(bytes(create('child.n', 0).returnOldValue()), bytes(create('child.n', 0, true)))
        assert.deepEqual(bytes(create('child.n', 0, true).returnNewValue()), bytes(create('child.n', 0, false)))
      }
    })
  }
  it('rejects empty path components before constructing a numeric control', () => {
    for (const path of ['', ' ', '.n', 'child.', 'child..n', 'child. .n']) for (const create of [P.increment, P.multiply]) {
      assert.throws(() => create(path, 1), /property path/)
    }
  })
  it('bounds nested POF updater controls and rejects unsupported nested entry updaters', () => {
    const codec = new PofContext()
    const cyclic = new extractor.CompositeUpdater(new extractor.UniversalExtractor('child'), new extractor.UniversalUpdater('n'))
    cyclic.updater = cyclic
    assert.throws(() => codec.serializeControl('processor', P.increment(cyclic, 1)), /POF/)
    const unsupported = new extractor.CompositeUpdater(new extractor.UniversalExtractor('child'), new extractor.PofUpdater(0))
    assert.throws(() => codec.serializeControl('processor', P.increment(unsupported, 1)), /POF/)
    let deep = new extractor.UniversalUpdater('n')
    for (let i = 0; i < 70; i++) deep = new extractor.CompositeUpdater(new extractor.UniversalExtractor('child'), deep)
    assert.throws(() => codec.serializeControl('processor', P.increment(deep, 1)), /POF.*limit/)
  })
})
