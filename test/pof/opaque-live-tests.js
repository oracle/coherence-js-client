/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { describe, it } = require('mocha')
const { Session, PofFrame, pof } = require('../../lib')
const { frames, binding, versioned } = require('./opaque')

for (const cacheProtocol of ['v0', 'v1']) {
  describe(cacheProtocol + ' opaque future fields on POF storage', function () {
    this.timeout(20000)
    it('forwards ten unbound Java records and retains typed future fields after an edit', async () => {
      const session = new Session({ format: 'pof', cacheProtocol, pofTypes: [binding] })
      const observer = new Session({ format: 'pof' })
      const name = 'pof-opaque-' + randomUUID()
      const cache = session.getCache(name)
      const raw = cache.encoded()
      const peer = observer.getCache(name).encoded()
      try {
        for (const [kind, bytes] of Object.entries(frames)) {
          await raw.set(kind, new PofFrame(bytes))
          assert.deepEqual((await peer.get(kind)).toBuffer(), bytes)
          assert.deepEqual((await raw.getAll([kind])).get(kind).toBuffer(), bytes)
          const newer = versioned(bytes)
          await raw.set(kind, new PofFrame(newer))
          const value = await cache.get(kind)
          assert.equal(value.label, kind)
          value.label = 'edited'
          await cache.set(kind, value)
          const expected = new PofFrame(newer).withProperty(pof.encode('edited'), 0).toBuffer()
          assert.deepEqual((await peer.get(kind)).toBuffer(), expected)
          assert.equal((await cache.get(kind)).label, 'edited')
          console.log('OPAQUE_LIVE', cacheProtocol, kind)
        }
        await cache.set('scalar', 42)
        assert.equal(await cache.get('scalar'), 42)
      } finally {
        await Promise.all([session.close(), observer.close()])
      }
    })
  })
}
