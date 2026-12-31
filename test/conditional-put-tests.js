/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { Filters, Processors, processor, util } = require('../lib')
const { PofContext } = require('../lib/pof-context')
const { PofSerializer } = require('../lib/pof')

const variants = [
  ['factory default', true, (f, v) => Processors.conditionalPut(f, v)],
  ['factory false', false, (f, v) => Processors.conditionalPut(f, v, false)],
  ['factory true', true, (f, v) => Processors.conditionalPut(f, v, true)],
  ['constructor default', true, (f, v) => new processor.ConditionalPut(f, v)],
  ['constructor false', false, (f, v) => new processor.ConditionalPut(f, v, false)],
  ['returnCurrent', true, (f, v) => Processors.conditionalPut(f, v, false).returnCurrent()],
  ['returnCurrent false', false, (f, v) => Processors.conditionalPut(f, v, true).returnCurrent(false)]
]

for (const format of ['json', 'pof']) {
  describe('ConditionalPut operands on ' + format, () => {
    const codec = format === 'json' ? new util.JSONSerializer() : new PofContext()
    const requests = new util.RequestFactory('conditional-zero', '', codec)
    const wire = new PofSerializer()
    for (const [name, returns, create] of variants) {
      it('retains zero values, explicit null and the return flag in ' + name, () => {
        for (const value of [0, false, '', null, 7]) {
          const control = create(Filters.always(), value)
          const envelopes = [requests.invoke('one', control), requests.invokeAll(['one'], control),
            requests.invokeAll(Filters.always(), control)]
          for (const request of envelopes) {
            const bytes = request.getProcessor_asU8()
            if (format === 'json') {
              const decoded = JSON.parse(Buffer.from(bytes).toString('utf8', 1))
              assert.equal(decoded['@class'], 'processor.ConditionalPut')
              assert.equal(Object.hasOwn(decoded, 'value'), true)
              assert.equal(decoded.value, value)
              assert.equal(decoded.return, returns)
            } else {
              const decoded = wire.deserialize(bytes)
              assert.equal(decoded.typeId, 92)
              const fields = new Map(decoded.fields)
              assert.equal(fields.has(1), true)
              assert.deepEqual(fields.get(1), wire.deserialize(codec.serialize(value)))
              assert.equal(fields.get(2)?.value ?? false, returns)
            }
          }
        }
      })
    }
  })
}
