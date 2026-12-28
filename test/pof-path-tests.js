/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */


const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { extractor, Extractors, Filters, Processors, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')
const fixtures = require('./pof/fixtures')
const frames = fixtures('Path', 'd37ce5bfa4bd81815dfcf21ca850b33d8d6a5d35e8abcabd1f49aabcce590b09')
const factory = new util.RequestFactory('paths', '', new PofContext())
const field = Extractors.pof
const index = x => factory.addIndex(x).getExtractor_asU8()
const keys = f => factory.keySet(f).getFilter_asU8()
const invoke = p => factory.invoke('k', p).getProcessor_asU8()
const extract = x => invoke(Processors.extract(x))
const update = (path, value) => Processors.update(new extractor.PofUpdater(path), value)

describe('POF path and key controls', () => {
  it('matches the Java navigators, extractors, filters and processors', () => {
    const codec = new PofSerializer()
    const child = (bytes, i) => codec.serialize(codec.deserialize(bytes).fields[i][1])
    const owner = field(0, 'String')
    const balance = field(1, 'Long')
    const key = Extractors.key()
    const keyId = Extractors.key(balance)
    const zero = index(field(0))
    const nested = index(field([0, 1]))
    const updateNested = invoke(update([0, 1], 43n))
    const updateNull = invoke(update(0, null))
    fixtures.checkFrames(frames, {
      pathZero: child(zero, 1),
      pathNested: child(nested, 1),
      zero,
      nested,
      owner: index(owner),
      short: index(field(1, 'Short')),
      integer: index(field(1, 'Integer')),
      long: index(balance),
      float: index(field(1, 'Float')),
      double: index(field(1, 'Double')),
      boolean: index(field(1, 'Boolean')),
      octet: index(field(1, 'Octet')),
      binary: index(field(1, 'Binary')),
      nestedLong: index(field([0, 1], 'Long')),
      key: index(key),
      keyTenant: index(Extractors.key('tenant')),
      keyId: index(keyId),
      keyZero: index(field(0).fromKey()),
      keyNested: index(field([0, 1], 'Integer').fromKey()),
      keyFilter: keys(Filters.equal(key, 1n)),
      idFilter: keys(Filters.equal(keyId, 9007199254740993n)),
      balanceFilter: keys(Filters.greater(balance, 41n)),
      extractKey: extract(key),
      extractOwner: extract(owner),
      projection: extract(Extractors.multi([keyId, owner, balance])),
      updaterZero: child(updateNull, 0),
      updaterNested: child(updateNested, 0),
      updateBalance: invoke(update(1, 43n)),
      updateNested,
      updateZero: invoke(update(1, 0)),
      updateNull
    })
    assert.deepEqual(factory.removeIndex(balance).getExtractor_asU8(), frames.long)
    assert.deepEqual(factory.invokeAll(Filters.always(), update(1, 43n)).getProcessor_asU8(), frames.updateBalance)
  })

  it('copies paths and retargets an extractor without changing the original', () => {
    const path = [0, 1]
    const nested = new extractor.PofExtractor(path, 'Long')
    const updater = new extractor.PofUpdater(path)
    path.reverse()
    assert.throws(() => nested.path.reverse(), TypeError)
    assert.throws(() => updater.path.reverse(), TypeError)
    assert.equal(nested.fromKey().target, 'key')
    assert.deepEqual(index(nested), frames.nestedLong)
    assert.deepEqual(invoke(Processors.update(updater, 43n)), frames.updateNested)
    assert.deepEqual(index(Extractors.key(new extractor.KeyExtractor())), frames.key)
    assert.doesNotThrow(() => index(field(new Array(64).fill(0x7ffffffe))))
  })

  it('rejects invalid indexes, hints, targets and key delegates locally', () => {
    for (const path of [null, undefined, '1', [], new Array(1), new Array(65).fill(0), [0, -1], 0.5, Number.NaN, 0x7fffffff]) {
      assert.throws(() => field(path), /POF (property index|path)/)
      assert.throws(() => new extractor.PofUpdater(path), /POF (property index|path)/)
    }
    for (const type of [null, 0, 'long', 'toString', 'constructor']) {
      assert.throws(() => field(0, type), /type/)
    }
    assert.throws(() => new extractor.PofExtractor(0, 'Long', 1), /target/)
    for (const delegate of [null, {}, '', 'tenant.', 'a..b']) {
      assert.throws(() => Extractors.key(delegate), /key/)
    }
    assert.throws(() => new extractor.KeyExtractor(field(0)), /materialized key/)
  })

  it('requires access to an entry for binary paths and key extraction', () => {
    const ordinary = Extractors.extract('tenant')
    for (const entry of [Extractors.key(), field(1)]) {
      assert.throws(() => extract(ordinary.andThen(entry)), /Unsupported POF extractor/)
      assert.throws(() => extract(Extractors.key(Extractors.multi([entry]))), /Unsupported POF extractor/)
      const updater = new extractor.CompositeUpdater(entry, new extractor.UniversalUpdater('name'))
      assert.throws(() => invoke(Processors.update(updater, 'value')), /Unsupported POF extractor/)
    }
    assert.doesNotThrow(() => extract(field(0).andThen(Extractors.extract('length()'))))
    assert.doesNotThrow(() => extract(Extractors.key('nested.tenant')))
  })

  it('supports ordinary key extraction in JSON and keeps binary controls POF-only', () => {
    const json = new util.JSONSerializer()
    assert.deepEqual(json.deserialize(json.serialize(Extractors.key('tenant'))), {
      '@class': 'extractor.KeyExtractor',
      extractor: { '@class': 'extractor.UniversalExtractor', name: 'tenant' }
    })
    assert.throws(() => json.serialize(Filters.equal(field(0), 'Ada')), /PofExtractor requires/)
    assert.throws(() => json.serialize(update(0, 'Ada')), /PofUpdater requires/)
  })
})
