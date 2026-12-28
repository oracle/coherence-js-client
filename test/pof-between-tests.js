/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { Extractors, filter, Filters, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const fixtures = require('./pof/fixtures')

const frames = fixtures('Between', '03491fa8297185ef6d7e82e9dc0580a99ed07f9422d5e22a7496d7829fec38aa')
const identity = Extractors.identity()
const pof = new util.RequestFactory('ranges', '', new PofContext())
const json = new util.RequestFactory('ranges', '', new util.JSONSerializer())

for (const [name, between] of [
  ['Filters.between', Filters.between],
  ['BetweenFilter', (...args) => new filter.BetweenFilter(...args)]
]) {
  describe(name + ' endpoints', () => {
    it('matches Java defaults, explicit flags and boxed Long in POF requests', () => {
      const encode = (...args) => pof.keySet(between(identity, ...args)).getFilter_asU8()
      fixtures.checkFrames(frames, {
        inclusive: encode(1, 3),
        exclusive: encode(1, 3, false, false),
        lowerOnly: encode(1, 3, undefined, false),
        upperOnly: encode(1, 3, false),
        long: encode(1n, 3n)
      })
      assert.deepEqual(encode(1, 3, true, true), frames.inclusive)
      assert.deepEqual(encode(1, 3, false, true), frames.upperOnly)
      assert.deepEqual(encode(1, 3, true, false), frames.lowerOnly)
    })

    it('includes each omitted endpoint independently in JSON requests', () => {
      for (const [flags, lower, upper] of [
        [[], 'GreaterEquals', 'LessEquals'],
        [[false, false], 'Greater', 'Less'],
        [[undefined, false], 'GreaterEquals', 'Less'],
        [[false], 'Greater', 'LessEquals']
      ]) {
        const request = json.keySet(between(identity, 1, 3, ...flags))
        const control = JSON.parse(Buffer.from(request.getFilter_asU8()).subarray(1).toString())
        assert.equal(control['@class'], 'filter.BetweenFilter')
        assert.deepEqual(control.filters.map(f => [f['@class'], f.value]), [
          ['filter.' + lower + 'Filter', 1], ['filter.' + upper + 'Filter', 3]
        ])
      }
    })
  })
}
