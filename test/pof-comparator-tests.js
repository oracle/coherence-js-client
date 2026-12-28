/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { util, Filters, Extractors, SafeComparator, InverseComparator, ExtractorComparator, ChainedComparator } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const fixtures = require('./pof/fixtures')
const controls = fixtures('Control', '5c47e24004e43becf5e939018888e98d4de5cf07ca5077c0f5da436244115be9')
const frames = fixtures('Comparator', 'b00aa56fcce63b75860096316f7f9f6f4e5d8ef03887ddc7a6defc3d0b304bb5')
const filter = Filters.always()
const requests = new util.RequestFactory('orders', '', new PofContext())
const balance = new ExtractorComparator('balance')
const owner = new ExtractorComparator(Extractors.extract('owner'))
const secondary = new InverseComparator(owner)
const chain = new ChainedComparator([balance, secondary])

describe('Query comparators', () => {
  it('writes the JSON alias first at every level', () => {
    const json = new util.RequestFactory('orders', '', new util.JSONSerializer())
    const payload = cmp => Buffer.from(json.values(filter, cmp).getComparator_asU8()).subarray(1).toString()
    assert.equal(payload(new SafeComparator()), '{"@class":"comparator.SafeComparator","nullFirst":true}')
    assert.equal(payload(new SafeComparator(false)), '{"@class":"comparator.SafeComparator","nullFirst":false}')
    const visit = value => {
      if (Array.isArray(value)) value.forEach(visit)
      else if (value && typeof value === 'object') {
        assert.equal(Object.keys(value)[0], '@class')
        Object.values(value).forEach(visit)
      }
    }
    const order = JSON.parse(payload(new SafeComparator(chain, false)))
    visit(order)
    assert.equal(order.nullFirst, false)
    assert.equal(order.comparator.comparators[0].extractor.name, 'balance')
    assert.equal(order.comparator.comparators[1].comparator.extractor.name, 'owner')
  })

  it('matches all Java controls in values, entries and index requests', () => {
    const orders = {
      safe: new SafeComparator(),
      safeLast: new SafeComparator(false),
      safeExtract: new SafeComparator(balance),
      inverse: new InverseComparator(balance),
      extractorComparator: balance,
      descending: new InverseComparator(),
      safeExtractLast: new SafeComparator(balance, false),
      nestedProperty: new ExtractorComparator('account.balance'),
      one: new ChainedComparator([balance]),
      chain,
      chainAscending: new ChainedComparator([balance, owner]),
      inverseChain: new InverseComparator(chain),
      safeChain: new SafeComparator(chain),
      nestedChain: new ChainedComparator([new SafeComparator(balance), new ChainedComparator([secondary])])
    }
    const expected = { ...frames }
    for (const name of ['safe', 'safeLast', 'safeExtract', 'inverse', 'extractorComparator']) {
      expected[name] = controls[name]
    }
    for (const build of [
      order => requests.values(filter, order),
      order => requests.entrySet(filter, order),
      order => requests.addIndex(Extractors.identity(), true, order)
    ]) {
      fixtures.checkFrames(expected, Object.fromEntries(Object.entries(orders).map(([name, order]) =>
        [name, build(order).getComparator_asU8()])))
    }
  })

  it('owns the chain and rejects ambiguous or unsupported members locally', () => {
    const list = [balance, secondary]
    const copy = new ChainedComparator(list)
    list.reverse()
    assert.deepEqual(requests.values(filter, copy).getComparator_asU8(), frames.chain)
    assert.throws(() => copy.comparators.reverse(), TypeError)
    for (const bad of [[], null, [{}], [balance, null], new Array(2)]) {
      assert.throws(() => new ChainedComparator(bad), /comparator/)
    }
    for (const bad of [null, '', 'x..y', Extractors.key(), Extractors.pof(0)]) {
      assert.throws(() => new ExtractorComparator(bad), /compar/)
    }
    assert.throws(() => new InverseComparator(false), /comparator/)
    assert.throws(() => new SafeComparator(balance, 1), /boolean/)
    const unknown = { '@class': 'comparator.Custom' }
    const unsupported = new ChainedComparator([new InverseComparator(unknown)])
    assert.throws(() => requests.entrySet(filter, unsupported), /Unsupported POF comparator/)
    const parameterized = new ExtractorComparator(Extractors.extract('substring', [1]))
    assert.throws(() => requests.values(filter, parameterized), /Unsupported POF extractor/)
    let deep = new SafeComparator()
    for (let i = 0; i < 65; i++) deep = new InverseComparator(deep)
    assert.throws(() => requests.values(filter, deep), /nesting limit/)
  })
})
