/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { it } = require('mocha')
const { Aggregators: A, event, Extractors: E, filter, Filters: F, Processors: P } = require('../../lib')
const { withProcessorScenario } = require('./processor-scenario')

async function checkRoles ({ cache, near, observer, before }) {
  const inserts = F.event(F.always(), filter.MapEventFilter.INSERTED)
  const invalid = [
    () => cache.invoke('one', P.conditionalPut(inserts, 99)),
    () => cache.invoke('one', P.nop().andThen(P.conditionalRemove(F.not(inserts)))),
    () => cache.invokeAll(['one'], P.conditionalPutAll(inserts, new Map([['one', 99]]))),
    () => cache.invokeAll([], P.nop().when(inserts)),
    () => cache.invokeAll(F.any(inserts), P.conditionalRemove(F.always())),
    () => cache.aggregate(F.not(inserts), A.count()),
    () => cache.aggregate(A.groupBy(E.identity(), A.count(), inserts))
  ]
  const methods = ['waitForReady', 'invoke', 'invokeAll', 'aggregate']
  const originals = methods.map(name => cache.client[name])
  try {
    for (const name of methods) cache.client[name] = assert.fail
    for (const send of invalid) await assert.rejects(send(), /Listener-only event filter|Unsupported POF filter/)
    assert.equal(await near.get('one'), 7)
    assert.equal(near.stats.invalidations, before)
  } finally {
    for (const [i, name] of methods.entries()) cache.client[name] = originals[i]
  }

  const listener = new event.MapListener()
  await cache.addMapListener(listener, inserts)
  try {
    const next = once(listener, event.MapEventType.INSERT, { signal: AbortSignal.timeout(10000) })
    await cache.set('reuse', 43)
    const [change] = await next
    assert.equal(change.key, 'reuse')
    assert.equal(change.newValue, 43)
  } finally {
    await cache.removeMapListener(listener, inserts)
  }
  assert.equal(await cache.aggregate(F.equal(E.identity(), 7), A.count()), 1)
  await observer.assertStored('one', 7)
  await observer.assertStored('other', 31)
  await observer.assertStored('reuse', 43)
  assert.equal(observer.reads, 5)
  return [invalid.length, observer.reads]
}

for (const cacheProtocol of ['v0', 'v1']) for (const format of ['json', 'pof']) for (const storage of ['java', 'pof']) {
  it(`reserves event filters for listeners on ${cacheProtocol} ${format} to ${storage}`, async function () {
    this.timeout(30000)
    const options = { prefix: 'filter-roles', cacheProtocol, format, storage }
    await withProcessorScenario(options, async scenario => {
      const counts = await checkRoles(scenario)
      console.log('JSON_FILTER_ROLES', cacheProtocol, format, storage, ...counts)
    })
  })
}
