/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { describe, it } = require('mocha')
const { Filters: F, Processors: P, PriorityProcessor, processor, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')

function normalize (value) {
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([k, v]) => k !== 'target' || v !== 0)
    .map(([k, v]) => [k, k === '@class' ? v.replace(/^util\./, '') : normalize(v)]))
  return value
}
function controls () {
  const conditional = P.conditionalPutAll(F.always(), new Map())
  const versioned = P.versionedPutAll(new Map(), true, true)
  const result = { conditional, conditionalNever: P.conditionalPutAll(F.never(), new Map()) }
  for (const insert of [false, true]) for (const current of [false, true]) {
    result['versioned' + Number(insert) + Number(current)] = P.versionedPutAll(new Map(), insert, current)
  }
  return { ...result, conditionalComposite: conditional.andThen(P.extract()), versionedComposite: versioned.andThen(P.extract()),
    conditionalPriority: new PriorityProcessor(conditional), versionedPriority: new PriorityProcessor(versioned) }
}

describe('Empty processor maps', () => {
  for (const [format, codec, column] of [['json', new util.JSONSerializer(), 1], ['pof', new PofContext(), 2]]) {
    const factory = new util.RequestFactory('empty-maps', '', codec)
    const bytes = p => Buffer.from(factory.invoke('one', p).getProcessor_asU8())
    it(`matches Java empty maps, flags and nested controls on ${format}`, () => {
      const rows = readFileSync(join(__dirname, 'pof/EmptyProcessorMapFixtures.tsv'), 'utf8').trim().split('\n').map(s => s.split('\t'))
      assert.deepEqual(rows.map(r => r[0]), Object.keys(controls()))
      for (const row of rows) for (const send of [p => factory.invoke('one', p),
        p => factory.invokeAll(['one'], p), p => factory.invokeAll(F.always(), p), p => factory.invokeAll([], p)]) {
        const actual = Buffer.from(send(controls()[row[0]]).getProcessor_asU8())
        const expected = Buffer.from(row[column], 'hex')
        if (format === 'json') assert.deepEqual(normalize(JSON.parse(actual.subarray(1))), normalize(JSON.parse(expected.subarray(1))), row[0])
        else assert.deepEqual(actual, expected, row[0])
      }
    })
    it(`retains an empty operand after the caller fills its map on ${format}`, () => {
      for (const create of [map => new processor.ConditionalPutAll(F.always(), map),
        map => new processor.VersionedPutAll(map, true, true)]) {
        const input = new Map(), control = create(input), original = bytes(control)
        input.set('one', 99)
        assert.deepEqual(bytes(control), original)
        assert.deepEqual(bytes(control), bytes(create(new Map())))
        if (format === 'json') assert.deepEqual(JSON.parse(original.subarray(1)).entries, { entries: [] })
      }
    })
    it(`validates required controls even when the processor map is empty on ${format}`, () => {
      assert.throws(() => bytes(P.conditionalPutAll(null, new Map())), /JSON|POF/)
      assert.throws(() => bytes(P.nop().andThen(P.conditionalPutAll(undefined, new Map()))), /JSON|POF/)
      assert.doesNotThrow(() => bytes(P.versionedPutAll(new Map(), true, true)))
    })
  }
})
