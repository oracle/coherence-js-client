/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { describe, it } = require('mocha')
const { PofFrame, Session } = require('../lib')

describe('Framed and typed values on a live cache', function () {
  this.timeout(15000)

  it('shares a cache handle and preserves previous and partial bulk results', async () => {
    const session = new Session({ format: 'pof' })
    try {
      const cache = session.getCache('pof-frame-' + randomUUID())
      const view = cache.encoded()
      const one = new PofFrame(Buffer.from('154101', 'hex'))
      const two = new PofFrame(Buffer.from('154102', 'hex'))
      assert.equal(await view.set('a', one), null)
      assert.equal(await cache.get('a'), 1)
      assert.equal(await cache.set('a', 2), 1)
      assert.deepEqual((await view.set('a', one)).toBuffer(), two.toBuffer())
      await view.setAll(new Map([['a', two], ['b', one]]))
      const result = await view.getAll(['a', 'b', 'c'])
      assert.equal(result.size, 2)
      assert.deepEqual(result.get('a').toBuffer(), two.toBuffer())
      assert.deepEqual(result.get('b').toBuffer(), one.toBuffer())
      assert.equal(await view.get('c'), null)
      await cache.destroy()
      await assert.rejects(view.get('a'), /destroyed/)
    } finally {
      await session.close()
    }
  })
})
