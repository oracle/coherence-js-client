/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { describe, it } = require('mocha')
const { util, Processors: P, Filters: F, processor } = require('../lib')
const { PofContext } = require('../lib/pof-context')

for (const codec of [new util.JSONSerializer(), new PofContext()]) {
  describe(codec.format + ' processor-chain reuse', () => {
    const factory = new util.RequestFactory('chains', '', codec)
    const bytes = p => Buffer.from(factory.invoke('one', p).getProcessor_asU8())

    it('keeps the original, older wrappers and sibling chains independent', () => {
      const base = P.nop().andThen(P.nop())
      const wrapped = base.when(F.always())
      const before = bytes(base), wrapperBefore = bytes(wrapped)
      const write = base.andThen(P.conditionalPut(F.always(), 99))
      const read = base.andThen(P.extract())
      const longer = write.andThen(P.extract())
      assert.notEqual(write, base)
      assert.notEqual(read, base)
      assert.notEqual(longer, write)
      assert.deepEqual(bytes(base), before)
      assert.deepEqual(bytes(wrapped), wrapperBefore)
      assert.deepEqual([base, write, read, longer].map(p => p.processors.length), [2, 3, 3, 4])
      assert.notEqual(write.processors, read.processors)
      assert.deepEqual(bytes(write), bytes(new processor.CompositeProcessor(P.nop(), P.nop(), P.conditionalPut(F.always(), 99))))
      assert.deepEqual(bytes(read), bytes(new processor.CompositeProcessor(P.nop(), P.nop(), P.extract())))
    })

    it('extends frozen composites and preserves nested result structure', () => {
      const base = P.nop().andThen(P.nop())
      const before = bytes(base)
      Object.freeze(base.processors)
      Object.freeze(base)
      const nested = base.andThen(base)
      assert.deepEqual(bytes(base), before)
      assert.deepEqual(nested.processors, [base.processors[0], base.processors[1], base])
      assert.deepEqual(bytes(nested), bytes(new processor.CompositeProcessor(P.nop(), P.nop(), base)))
      assert.doesNotThrow(() => bytes(P.nop().andThen(base).andThen(P.extract())))
    })

    it('shares configured child processors without sharing the step array', () => {
      const child = P.conditionalPut(F.never(), 0, false)
      const base = P.nop().andThen(child)
      const branch = base.andThen(P.extract())
      assert.equal(base.processors[1], child)
      assert.equal(branch.processors[1], child)
      child.returnCurrent(true)
      assert.deepEqual(bytes(base), bytes(new processor.CompositeProcessor(P.nop(), child)))
      assert.deepEqual(bytes(branch), bytes(new processor.CompositeProcessor(P.nop(), child, P.extract())))
    })
  })
}
