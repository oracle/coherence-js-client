/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { RequestError } = require('../../lib/v1/transport')
const { randomUUID } = require('node:crypto')
const { describe, it, beforeEach, afterEach } = require('mocha')
const { Session, Filters, Extractors, Processors, PofFrame } = require('../../lib')
const { PofSerializer } = require('../../lib/pof')
const { Account, accountType } = require('./account')

const identity = Extractors.identity()
const wire = new PofSerializer()

for (const [storage, cacheProtocol] of [['pof', 'v0'], ['java', 'v0'], ['pof', 'v1'], ['java', 'v1']]) {
  const serverError = cacheProtocol === 'v1' ? RequestError : { code: 13 }
  describe(cacheProtocol + ' POF query filters and extractors on ' + storage + ' storage', function () {
    this.timeout(15000)
    let session, cache
    beforeEach(() => {
      session = new Session({ cacheProtocol, format: 'pof', pofTypes: [accountType] })
      cache = session.getCache(storage + '-js-query-' + randomUUID())
    })
    afterEach(async () => { await session.close() })

    async function matches (predicate, ...keys) {
      assert.deepEqual(new Set(await cache.keys(predicate)), new Set(keys))
    }

    for (const type of ['List', 'Object[]']) {
      it('selects ' + type + ' rows by boxed width, null and empty operands', async () => {
        // Seed distinct Java collections and object arrays using the encoded API.
        const integer = { type: 'Integer', value: 1 }
        const long = { type: 'Long', value: 1n }
        const frame = (...value) => new PofFrame(wire.serialize({ type, value }))
        await cache.encoded().setAll(new Map([
          ['both', frame({ type: 'Integer', value: 0 }, long, { type: 'null' })],
          ['one', frame(long)], ['int', frame(integer)], ['empty', frame()]
        ]))
        const [one, all, any] = type === 'List'
          ? [Filters.contains, Filters.containsAll, Filters.containsAny]
          : [Filters.arrayContains, Filters.arrayContainsAll, Filters.arrayContainsAny]
        const operands = new Set([0, 1n])
        await matches(one(identity, null), 'both')
        await matches(one(identity, 1), 'int')
        await matches(all(identity, operands), 'both')
        await matches(any(identity, operands), 'one', 'both')
        await matches(all(identity, new Set()), 'one', 'both', 'int', 'empty')
        await matches(any(identity, new Set()))
      })
    }

    it('combines LIKE escapes, ignore-case and Java regular expressions', async () => {
      await cache.setAll(new Map([['a', 'A_0'], ['b', 'Abc'], ['c', 'abc']]))
      await matches(Filters.like(identity, 'a!_%', '!', true), 'a')
      await matches(Filters.like(identity, 'A£_%', '£'), 'a')
      await matches(Filters.regex(identity, 'A.*').and(Filters.not(Filters.like(identity, '%c'))), 'a')
    })

    it('filters and projects typed values, distinguishes missing keys and propagates invalid properties', async () => {
      await cache.setAll(new Map([
        ['a', new Account('Ada', 42n, 'EUR')], ['b', new Account(null, 0n, null)],
        ['c', new Account('Jane', 9007199254740993n, 'USD')]
      ]))
      const multi = Extractors.multi('owner,balance')
      const project = Processors.extract(multi)
      await matches(Filters.contains(multi, 42n).and(Filters.regex('owner', 'A.*')), 'a')
      assert.deepEqual(await cache.invoke('a', project), ['Ada', 42n])
      assert.deepEqual(await cache.invoke('missing', project), [null, null])
      const rows = await cache.invokeAll(['a', 'b', 'c'], project)
      assert.deepEqual(new Map(rows), new Map([
        ['a', ['Ada', 42n]], ['b', [null, 0n]], ['c', ['Jane', 9007199254740993n]]
      ]))
      await assert.rejects(cache.invoke('a', Processors.extract(Extractors.multi('owner,absent'))), serverError)
      assert.deepEqual(await cache.invoke('a', project), ['Ada', 42n])
    })
  })
}
