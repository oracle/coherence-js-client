/*
 * Copyright (c) 2027 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Copied into the installed application. Only the public package entry point is used.
const assert = require('node:assert/strict')
const { realpathSync } = require('node:fs')
const { join, sep } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { once } = require('node:events')
const { relay } = require('./relay.cjs')
const { Aggregators, Extractors, Filters, SafeComparator, InverseComparator, Session, UnsupportedOperationError,
  UncertainMutationError, event, pof } = require('@oracle/coherence')

class Key {
  constructor (tenant, id) {
    this.tenant = tenant
    this.id = id
  }
}
class Associated extends Key {}
class Asset {}
class Parcel extends Asset {}
const fields = [
  { index: 0, name: 'tenant', type: 'String' }, { index: 1, name: 'id', type: 'Long' }
]
const pofTypes = [
  { typeId: 10001, version: 0, ctor: Key, properties: fields },
  { typeId: 10004, version: 0, ctor: Associated, properties: fields },
  { typeId: 8101, version: 1, portable: true, ctor: Asset, properties: [
    { index: 0, name: 'number', type: 'Long' }, { index: 1, name: 'name', type: 'String' }
  ] },
  { typeId: 8103, version: 2, portable: true, ctor: Parcel, properties: [
    { index: 0, name: 'insured', type: 'Boolean' }, { index: 1, name: 'weight', type: 'Integer' }
  ] }
]

async function records (native, grpc, levels = [5, 5, 5]) {
  const left = native.getCache('parcels')
  const right = grpc.getCache('parcels')
  for (const cache of [left, right]) {
    const rows = await cache.getAll(['missing', 'nullable', 'zero'])
    assert.equal(rows.size, 2)
    assert.equal(rows.has('missing'), false)
    assert.equal(rows.get('nullable'), null)
    assert.equal(rows.get('zero'), 0)
    assert.equal(await cache.getOrDefault('missing', 9), 9)
    assert.equal(await cache.getOrDefault('nullable', 9), null)
    assert.deepEqual((await cache.encoded().get('nullable')).toBuffer(), pof.encode(null).toBuffer())
  }
  const membership = []
  for await (const key of left.streamKeys(Filters.always().forKeys(new Set(['missing', 'nullable', 'zero'])))) membership.push(key)
  assert.deepEqual(new Set(membership), new Set(['nullable', 'zero']))
  const key = new Key('shipment', 9000000001n)
  const original = await left.get(key)
  assert.deepEqual(original, Object.assign(new Parcel(), {
    name: 'original', number: key.id, weight: 12, insured: true
  }))
  await left.set(key, pof.withChanges(original, { name: 'updated' }))
  // Each registration owns its own read. Keep the unregistered Tracked level.
  const current = await right.get(key)
  assert.equal(current.name, 'updated')
  assert.deepEqual([8101, 8102, 8103].map(id => pof.dataVersion(current, id)), levels)
  await right.set(key, pof.withChanges(current, { weight: 29 }))
  assert.equal((await left.get(key)).weight, 29)
  assert.deepEqual((await left.encoded().get(key)).toBuffer(), (await right.encoded().get(key)).toBuffer())
}

async function keys (native, grpc) {
  const a = new Associated('north', 100n)
  const b = new Associated('north', 200n)
  const left = native.getCache('shared-associated')
  const right = grpc.getCache('shared-associated')
  assert.equal(await right.set(a, 73n), 71n)
  assert.equal(await left.set(b, 79n), null)
  for (const cache of [left, right]) {
    const rows = await cache.getAll([a, b])
    assert.equal(rows.size, 2)
    assert.equal(rows.get(new Associated('north', 100n)), 73n)
    assert.equal(rows.get(new Associated('north', 200n)), 79n)
  }
  const associated = await left.keys(Filters.always().associatedWith('north'))
  assert.deepEqual(new Set(Array.from(associated, key => key.id)), new Set([100n, 200n]))
  // Outside POF's compact integer range, the Integer and Long tags differ.
  const ints = native.getCache('shared-widths')
  const longs = grpc.getCache('shared-widths')
  assert.equal(await ints.set(42, 'int'), null)
  assert.equal(await longs.set(42n, 'long'), null)
  assert.equal(await ints.get(42n), 'long')
  assert.equal(await longs.get(42), 'int')
  const queried = []
  for await (const key of ints.streamKeys()) queried.push(key)
  assert.deepEqual(new Set(queried), new Set([42, 42n]))
}

async function pages (native, grpc, compareGrpc) {
  const values = [null,1,2,2,2,3,4,43]
  await grpc.getCache('shared-pages').setAll(new Map(values.map((v,i)=>[String(i),v])))
  for (const session of compareGrpc ? [native,grpc] : [native]) {
    const cache=session.getCache('shared-pages')
    for (const [order,expected] of [[new SafeComparator(),values],[new InverseComparator(),values.slice().reverse()]]) {
      const pager=cache.valuePager(Filters.always(),3,order), actual=[]
      for(let i=0;i<3;i++) actual.push(...await pager.next())
      assert.deepEqual(actual,expected)
      assert.deepEqual(await pager.next(),[])
    }
    const keys=cache.keyPager(Filters.always(),2), all=[]
    for(let i=0;i<4;i++) all.push(...await keys.next())
    assert.deepEqual(new Set(all),new Set(values.map((_,i)=>String(i))))
    assert.deepEqual(await keys.next(),[])
    const associated=session.getCache('shared-associated').entryPager(Filters.always(),1)
    const rows=[...await associated.next(),...await associated.next()]
    assert.deepEqual(new Map(rows.map(row=>[row.key.id,row.value])),new Map([[100n,73n],[200n,79n]]))
  }
  console.log('PASS installed numbered pages', compareGrpc ? 'qualified gRPC and native' : 'native', 'null/ties, complete/empty and associated identity')
}

async function until (condition, label) {
  const end = Date.now() + 10000
  while (!condition()) {
    if (Date.now() >= end) throw new Error('Missing ' + label)
    await delay(10)
  }
}

async function direction (writer, reader) {
  const name = 'from-' + writer.transport
  const from = writer.getCache(name)
  const to = reader.getCache(name)
  const wide = 9007199254740993n
  await from.setAll(new Map([['small', 2n], ['wide', 41n]]))
  const updates = []
  const listener = new event.MapListener()
  listener.on('update', e => updates.push([e.key, e.oldValue, e.newValue]))
  await to.addMapListener(listener, 'wide')
  try {
    assert.equal(await from.set('wide', wide), 41n)
    await until(() => updates.length, 'peer update')
  } finally {
    await to.removeMapListener(listener, 'wide')
  }
  assert.deepEqual(updates, [['wide', 41n, wide]])
  const identity = Extractors.identity()
  assert.deepEqual(Array.from(await to.keys(Filters.greater(identity, 40n))), ['wide'])
  assert.equal(await to.aggregate(Aggregators.longSum(identity)), wide + 2n)
  await to.release()
  const fresh = reader.getCache(name)
  assert.notEqual(to, fresh)
  assert.equal(await fresh.get('wide'), wide)
  assert.equal(from.active, true)

  const disposable = 'destroy-' + name
  const owner = writer.getCache(disposable)
  const peer = reader.getCache(disposable)
  await owner.set('key', 'value')
  assert.equal(await peer.get('key'), 'value')
  await owner.destroy()
  assert.equal(owner.destroyed, true)
  await until(() => !peer.active, 'remote deactivation')
  // The native peer gets a channel close, which alone cannot prove destruction.
  assert.equal(peer.destroyed, reader.transport === 'grpc')
  const replacement = reader.getCache(disposable)
  assert.notEqual(replacement, peer)
  assert.equal(await replacement.empty, true)
  assert.equal(await fresh.get('wide'), wide)
  console.log('PASS', name, 'full events, filter, wide sum, release, reacquire and peer deactivation')
}

async function lostReply (port, options, observer) {
  const link = await relay(port)
  let session
  try {
    session = await Session.connect({ ...options, address: '127.0.0.1:' + link.port, reconnect: true })
    const cache = session.getCache('routes')
    assert.equal(await cache.has('lost'), false)
    const held = link.hold()
    const cancel = new AbortController()
    const uncertain = assert.rejects(cache.set('lost', 77, 0, cancel.signal),
      e => e instanceof UncertainMutationError && e.cause === cancel.signal.reason)
    await held
    assert.equal(await observer.get('lost'), 77)
    cancel.abort()
    await uncertain
    assert.equal(session.capabilities.negotiated, undefined)
    assert.equal(await observer.set('lost', 78), 77)
    assert.equal(await cache.get('lost'), 78)
    assert.equal(session.capabilities.generation, 2)
    console.log('PASS gRPC observed applied 77, canceled Extend confirmation, recovered 78 without replay')
  } finally {
    await session?.close()
    await link.close()
  }
}

async function lostGrpcReply (port, version, observer) {
  const grpcLibrary = require('@grpc/grpc-js')
  const link = await relay(port)
  let session, cancel
  const intercept = (options, next) => {
    const call = new grpcLibrary.InterceptingCall(next(options), {
      sendMessage (message, send) {
        // Select the stream that actually writes, not the last stream opened:
        // the eager listener and cache data stream can initialize concurrently.
        cancel = () => call.cancelWithStatus(grpcLibrary.status.CANCELLED, 'installed caller cancellation')
        send(message)
      }
    })
    return call
  }
  try {
    session = new Session({ address: '127.0.0.1:' + link.port, cacheProtocol: version, format: 'pof', pofTypes,
      callOptions: () => ({ deadline: Date.now() + 10000, interceptors: [intercept] }) })
    const cache = session.getCache('routes')
    assert.equal(await cache.has('grpc-lost'), false)
    const held = link.hold()
    const pending = cache.set('grpc-lost', 77)
    const failed = assert.rejects(pending, error => error instanceof UncertainMutationError &&
      error.cause.code === grpcLibrary.status.CANCELLED)
    await held
    const end = Date.now() + 5000
    while (await observer.get('grpc-lost') !== 77) {
      if (Date.now() >= end) throw new Error('Missing independently applied gRPC write')
      await delay(10)
    }
    cancel()
    await failed
    assert.equal(await observer.set('grpc-lost', 78), 77)
    // Observe the physical loss before making a new fail-fast call. Calling
    // immediately after closing the relay can still see the old READY state.
    const disconnected = once(session, event.SessionLifecycleEvent.DISCONNECTED,
      { signal: AbortSignal.timeout(10000) })
    link.interrupt()
    await disconnected
    assert.equal(await cache.get('grpc-lost'), 78)
    assert.equal(await observer.get('grpc-lost'), 78)
    console.log('PASS Extend observed applied 77, canceled gRPC', version, 'confirmation, retained cache read 78 without replay')
  } finally {
    await session?.close()
    await link.close()
  }
}

module.exports = async function exercise (proxy, port, version, compareGrpcPages = false) {
  const address = '127.0.0.1:' + port
  const defaults = new Session({ address })
  const options = { transport: 'extend', address: '127.0.0.1:' + proxy, plaintext: true,
    format: 'pof', pofTypes, keyAssociation: key => key instanceof Associated ? key.tenant : null }
  let grpc, native
  try {
    grpc = await Session.connect({ transport: 'grpc', address, cacheProtocol: version, format: 'pof', pofTypes })
    native = await Session.connect(options)
    assert.equal(defaults.transport, 'grpc')
    assert.equal(defaults.options.format, 'json')
    assert.equal(defaults.capabilities.configuredCacheProtocol, 'v0')
    assert.equal(grpc.capabilities.configuredCacheProtocol, version)
    assert.equal(native.transport, 'extend')
    assert.deepEqual(native.capabilities.negotiated, { messaging: 3, cacheService: 1, namedCache: 11 })
    assert.equal(native.capabilities.negotiatedTopics, undefined)
    assert.equal(native.capabilities.operations.includes('getQueue'), false)
    assert.equal(native.capabilities.deployment, 'unknown')
    const text = defaults.getCache('shared-text')
    const shared = native.getCache('shared-text')
    assert.equal(await shared.ready, true)
    assert.equal(await text.set('hello', 'default'), 'java')
    assert.equal(await shared.set('hello', 'native'), 'default')
    assert.equal(await text.get('hello'), 'native')
    if (version === 'v0') {
      // The v1 endpoint is disabled on this member. Never fall back to v0 or Extend.
      const unsupported = await Session.connect({ transport: 'grpc', address, cacheProtocol: 'v1' })
      try {
        await assert.rejects(unsupported.getCache('shared-text').get('hello'), { code: 12 })
      } finally {
        await unsupported.close()
      }
      assert.equal(await shared.get('hello'), 'native')
      console.log('PASS gRPC v1 unavailable without fallback')
    }
    await records(native, grpc, compareGrpcPages ? [3, 4, 5] : undefined)
    await keys(native, grpc)
    await pages(native, grpc, compareGrpcPages)
    await direction(native, grpc)
    await direction(grpc, native)
    await lostReply(proxy, options, grpc.getCache('routes'))
    await lostGrpcReply(port, version, native.getCache('routes'))
    await grpc.close()
    assert.equal(await shared.set('hello', 'survivor'), 'native')
    await native.close()
    assert.equal(await text.set('hello', 'final'), 'survivor')
    console.log('PASS default gRPC JSON v0, gRPC POF', version, 'and Extend POF 3/1/11, keys, evolution and independent close')
  } finally {
    await Promise.all([grpc?.close(), native?.close(), defaults.close()])
  }
  const modules = realpathSync(join(__dirname, 'node_modules')) + sep
  for (const path of Object.keys(require.cache)) {
    if (!path.startsWith(__dirname + sep)) assert.fail('Foreign dependency ' + path)
    if (path.includes(sep + 'node_modules' + sep)) assert.ok(realpathSync(path).startsWith(modules))
  }
}
