/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { Session, event, pof, Extractors, Filters, Processors, Aggregators, InverseComparator,
  UncertainMutationError } = require('../../lib')
const { Transfer } = require('../../lib/internal/extend/operations')

class Associated {
  tenant = 'north'

  constructor (id) {
    this.id = id
  }
}

async function notification (promise) {
  let timeout
  try {
    return await Promise.race([promise, new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Missing lifecycle notification')), 5000)
    })])
  } finally {
    clearTimeout(timeout)
  }
}

async function operations (session, observer) {
  const related = session.getCache('associated')
  const a = new Associated(100n)
  const b = new Associated(200n)
  assert.equal(await related.get(a), 71n)
  const associated = new event.MapListener()
  const changed = Promise.withResolvers()
  associated.on('update', e => changed.resolve([e.key, e.oldValue, e.newValue]))
  await related.addMapListener(associated, new Associated(100n))
  await related.setAll(new Map([[a, 73n], [b, 79n]]))
  assert.deepEqual(await notification(changed.promise), [a, 71n, 73n])
  await related.removeMapListener(associated, a)
  const result = await related.getAll([a, b])
  assert.equal(result.size, 2)
  assert.equal(result.get(new Associated(200n)), 79n)
  assert.equal(result.get(a), 73n)
  const inTenant = await related.keys(Filters.always().associatedWith('north'))
  assert.equal(await inTenant.size, 2)
  const data = session.getCache('operations')
  const wide = 9007199254740993n
  await data.setAll(new Map([['nullable', null], ['wide', wide], ['changed', 0]]))
  const rows = await data.getAll(['missing', 'nullable', 'wide', 'changed'])
  assert.equal(rows.has('missing'), false)
  assert.equal(rows.get('nullable'), null)
  assert.equal(rows.get('wide'), wide)
  assert.equal(rows.get('changed'), 0)
  assert.equal(await data.hasEntry('missing', null), false)
  assert.equal(await data.hasEntry('nullable', null), true)
  assert.equal(await data.hasValue(wide), true)
  assert.equal(await data.removeMapping('missing', null), false)
  assert.equal(await data.replaceMapping('missing', null, 1), false)
  assert.equal(await data.replace('missing', 42), null)
  assert.equal(await data.replaceMapping('nullable', null, 1), true)
  assert.equal(await data.replace('nullable', null), 1)
  assert.equal(await data.setIfAbsent('nullable', 2), null)
  assert.equal(await data.setIfAbsent('nullable', 3, 60000), 2)
  assert.equal(await data.replace('nullable', null), 2)
  assert.equal(await data.removeMapping('nullable', null), true)
  assert.equal(await data.setIfAbsent('nullable', null, -1), null)
  assert.equal(await data.hasEntry('nullable', null), true)
  await data.setAll(new Map([['a', 7], ['b', 7]]), -1)
  const encoded = data.encoded()
  await encoded.setAll(new Map([['wide', pof.encode(wide)]]))
  assert.deepEqual((await encoded.getAll(['wide'])).get('wide').toBuffer(), pof.encode(wide).toBuffer())
  await data.set('expiring', 1, 1200)
  await data.setIfAbsent('short', 2, 1200)
  await data.setAll(new Map([['brief', 4]]), 1200)
  const temporary = ['expiring', 'short', 'brief']
  assert.equal((await data.getAll(temporary)).size, 3)
  const limit = Date.now() + 5000
  while ((await data.getAll(temporary)).size && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(await data.size, 5)
  const identity = Extractors.identity()
  assert.equal(await data.invoke('changed', Processors.conditionalPut(Filters.always(), 42)), null)
  assert.equal(await data.invoke('changed', Processors.extract(identity)), 42)
  const byKey = await data.invokeAll(['a', 'b'], Processors.extract(identity))
  assert.equal(byKey.size, 2)
  assert.equal(byKey.get('a'), 7)
  assert.equal(await data.aggregate(['wide'], Aggregators.longSum(identity)), wide)
  assert.deepEqual(await data.aggregate(['wide'], Aggregators.longSum(identity).andThen(Aggregators.count())), [wide, 1])
  const reduced = await data.aggregate(['a', 'b'], Aggregators.reduce(identity))
  assert.equal(reduced.size, 2)
  assert.equal(reduced.get('a'), 7)
  assert.equal(await data.aggregate([], Aggregators.count()), 0)
  assert.equal(await data.aggregate(Aggregators.count()), 5)
  const numbers = session.getCache('numbers')
  await numbers.setAll(new Map([['a', 7], ['b', 7], ['c', 42], ['d', 0]]))
  await numbers.addIndex(identity, true)
  try {
    const predicate = Filters.greater(identity, 1)
    assert.equal(await numbers.aggregate(predicate, Aggregators.count()), 3)
    const restricted = predicate.forKeys(new Set(['a', 'b', 'd']))
    const selected = Array.from(await numbers.keys(restricted))
    assert.equal(selected.length, 2)
    assert.deepEqual(new Set(selected), new Set(['a', 'b']))
    const matches = []
    await numbers.forEach((v, k) => matches.push(k), restricted)
    assert.equal(matches.length, 2)
    assert.deepEqual(new Set(matches), new Set(['a', 'b']))
    assert.equal((await numbers.invokeAll(restricted, Processors.extract(identity))).size, 2)
    assert.equal(await numbers.aggregate(restricted, Aggregators.count()), 2)
    const entries = await numbers.entries(predicate, new InverseComparator())
    assert.deepEqual(Array.from(entries, e => [e.key, e.value]), [['c', 42], ['a', 7], ['b', 7]])
    const found = []
    for await (const v of numbers.streamValues(predicate, { comparator: new InverseComparator() })) found.push(v)
    assert.deepEqual(found, [42, 7, 7])
  } finally {
    await numbers.removeIndex(identity)
  }
  await numbers.clear()
  assert.equal(await numbers.empty, true)
  const lifecycle = []
  for (const type of [event.MapLifecycleEvent.TRUNCATED, event.MapLifecycleEvent.DESTROYED]) {
    numbers.on(type, name => lifecycle.push([type, name]))
  }
  await numbers.set('k', 1)
  const sibling = observer.getCache('numbers')
  assert.equal(await sibling.get('k'), 1)
  const truncated = Promise.withResolvers()
  sibling.on(event.MapLifecycleEvent.TRUNCATED, truncated.resolve)
  await numbers.truncate()
  assert.equal(await notification(truncated.promise), 'numbers')
  assert.equal(await numbers.empty, true)
  assert.equal(session.getCache('numbers'), numbers)
  await numbers.set('k', 2)
  const closed = Promise.withResolvers()
  sibling.on(event.MapLifecycleEvent.RELEASED, closed.resolve)
  await numbers.destroy()
  assert.equal(await notification(closed.promise), 'numbers')
  assert.equal(sibling.active, false)
  assert.equal(sibling.destroyed, false)
  assert.equal(observer.closed, false)
  assert.equal(await observer.getCache('operations').size, 5)
  assert.equal(numbers.destroyed, true)
  assert.deepEqual(lifecycle, [[event.MapLifecycleEvent.TRUNCATED, 'numbers'], [event.MapLifecycleEvent.DESTROYED, 'numbers']])
  await assert.rejects(numbers.getAll([]), /released/)
  const fresh = session.getCache('numbers')
  assert.notEqual(fresh, numbers)
  assert.equal(await fresh.empty, true)
}

// Observe real partials in this isolated process. Cancel between accepted
// responses, before the next send. The Java owner checks the resulting subset.
async function pages (cache) {
  const original = Transfer.prototype.next
  const counts = []
  let stop
  Transfer.prototype.next = function (fields) {
    const n = this.rows.length
    const cookie = original.call(this, fields)
    counts.push(this.rows.length - n)
    if (cookie) stop?.abort()
    return cookie
  }
  try {
    const rows = new Map()
    for await (const entry of cache.streamEntries()) {
      assert.equal(entry.value, entry.key + '-' + 'x'.repeat(4096))
      rows.set(entry.key, entry.value)
    }
    assert.equal(rows.size, 257)
    const queries = counts.splice(0)
    assert.ok(queries.length > 1)
    const read = Processors.extract(Extractors.identity())
    const result = await cache.invokeAll(Filters.always(), read)
    assert.equal(result.size, 257)
    for (const [k, v] of rows) assert.equal(result.get(k), v)
    const invokes = counts.splice(0)
    assert.ok(invokes.length > 1)
    const update = Processors.conditionalPut(Filters.always(), 'changed-' + 'x'.repeat(4096)).andThen(read)
    stop = new AbortController()
    await assert.rejects(cache.invokeAll(Filters.always(), update, stop.signal), UncertainMutationError)
    assert.equal(counts.length, 1)
    assert.ok(counts[0] > 0 && counts[0] < 257)
    return [queries, invokes, counts[0]]
  } finally {
    Transfer.prototype.next = original
  }
}

module.exports = async function exerciseNativeOperations (port) {
  const session = await Session.connect({
    transport: 'extend', plaintext: true, address: '127.0.0.1:' + port, format: 'pof',
    keyAssociation: key => key instanceof Associated ? key.tenant : null,
    pofTypes: [{ typeId: 10004, version: 0, ctor: Associated, properties: [
      { index: 0, name: 'tenant', type: 'String' }, { index: 1, name: 'id', type: 'Long' }
    ] }]
  })
  let observer
  try {
    observer = await Session.connect({ transport: 'extend', plaintext: true, address: '127.0.0.1:' + port, format: 'pof' })
    await operations(session, observer)
    const [query, invoke, partial] = await pages(session.getCache('pages'))
    console.log('Native operations validated', JSON.stringify({ query, invoke, partial }))
  } finally {
    await Promise.all([observer?.close(), session.close()])
  }
}
