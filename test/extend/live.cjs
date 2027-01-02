/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { createHash, randomUUID } = require('node:crypto')
const { execFileSync, spawn } = require('node:child_process')
const { once } = require('node:events')
const { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } = require('node:fs')
const { ports } = require('./ports.cjs')
const { tmpdir } = require('node:os')
const { delimiter, isAbsolute, join, resolve } = require('node:path')
const { createInterface } = require('node:readline')
const { Session, UnsupportedOperationError, event, pof } = require('../../lib')
const { dataVersion, withChanges } = pof

class Key {
  tenant
  id
}
class Asset {
  number
  name
}
class Parcel extends Asset {
  insured
  weight
}
const pofTypes = [
  { typeId: 10001, version: 0, ctor: Key, properties: [
    { index: 0, name: 'tenant', type: 'String' }, { index: 1, name: 'id', type: 'Long' }
  ] },
  { typeId: 8101, version: 1, portable: true, ctor: Asset, properties: [
    { index: 0, name: 'number', type: 'Long' }, { index: 1, name: 'name', type: 'String' }
  ] },
  { typeId: 8103, version: 2, portable: true, ctor: Parcel, properties: [
    { index: 0, name: 'insured', type: 'Boolean' }, { index: 1, name: 'weight', type: 'Integer' }
  ] }
]

function executable (home, name) {
  const dir = process.env[home]
  assert.ok(dir && isAbsolute(dir), 'Set ' + home + ' to an absolute installation directory')
  return realpathSync(join(dir, process.platform === 'win32' ? name + '.exe' : name))
}

async function exercise (port) {
  const options = { transport: 'extend', plaintext: true, address: '127.0.0.1:' + port, format: 'pof', pofTypes }
  const first = await Session.connect(options)
  let second
  try {
    second = await Session.connect(options)
    assert.deepEqual(first.capabilities.negotiated, { messaging: 3, cacheService: 1, namedCache: 11 })
    const a = first.getCache('parcels')
    const alias = first.getMap('parcels')
    assert.equal(alias, a)
    const b = second.getCache('parcels')
    assert.notEqual(a, b)
    const raw = a.encoded()
    const present = await Promise.all(['missing', 'nullable', 'zero'].map(k => a.has(k)))
    assert.deepEqual(present, [false, true, true])
    assert.equal(await a.getOrDefault('missing', 9), 9)
    assert.equal(await a.getOrDefault('nullable', 9), null)
    assert.equal(await a.getOrDefault('zero', 9), 0)
    assert.equal(await raw.get('missing'), null)
    assert.deepEqual((await raw.get('nullable')).toBuffer(), pof.encode(null).toBuffer())
    assert.deepEqual((await raw.get('zero')).toBuffer(), pof.encode(0).toBuffer())
    await assert.rejects(a.set('zero', 7, -2), RangeError)
    assert.equal(await a.ready, true)
    assert.equal(await a.get('zero'), 0)
    assert.equal(await a.set('temp', false), null)
    assert.equal(await a.set('temp', ''), false)
    assert.equal(await a.set('temp', 0), '')
    assert.equal(await a.delete('temp'), 0)
    assert.equal(await a.delete('temp'), null)

    const key = Object.assign(new Key(), { tenant: 'shipment', id: 9000000001n })
    const original = await raw.get(key)
    const parcel = await a.get(key)
    assert.deepEqual(parcel, Object.assign(new Parcel(), {
      number: key.id, name: 'original', insured: true, weight: 12
    }))
    assert.deepEqual([8101, 8102, 8103].map(id => dataVersion(parcel, id)), [5, 5, 5])
    assert.deepEqual(await a.set(key, parcel), parcel)
    assert.deepEqual((await raw.get(key)).toBuffer(), original.toBuffer())
    const updated = withChanges(parcel, { name: 'updated', weight: 29 })
    const previous = await a.set(key, updated)
    assert.deepEqual(previous, parcel)
    const edited = await raw.get(key)
    // Typed evolvable records retain the exact registration that read them.
    await assert.rejects(b.set(key, previous), /Incompatible portable registration/)
    assert.deepEqual(await a.set(key, previous), updated)
    assert.deepEqual((await b.encoded().set(key, edited)).toBuffer(), original.toBuffer())
    assert.equal(await raw.set('js-null', pof.encode(null)), null)
    assert.deepEqual((await raw.set('js-null', pof.encode(null))).toBuffer(), pof.encode(null).toBuffer())
    assert.equal(await a.delete('nullable'), null)
    assert.equal(await b.has('nullable'), false)
    assert.equal(await b.has('js-null'), true)

    const releases = []
    alias.on(event.MapLifecycleEvent.RELEASED, n => releases.push(n))
    await alias.release()
    assert.deepEqual(releases, ['parcels'])
    await assert.rejects(a.get(key), /released/)
    const fresh = first.getCache('parcels')
    assert.notEqual(fresh, a)
    await a.release()
    assert.deepEqual((await fresh.encoded().get(key)).toBuffer(), edited.toBuffer())
    await first.close()
    await assert.rejects(fresh.get(key), /closed/)
    await b.set('written', 'survived')
    assert.deepEqual((await b.encoded().get(key)).toBuffer(), edited.toBuffer())

    // Optional independent older reader from the Go proof. It uses its own
    // relative POF config and the very same cache on this proxy.
    if (process.env.EXTEND_CLASSIC_PEER) {
      assert.ok(process.env.EXTEND_CLASSIC_HOME)
      assert.ok(isAbsolute(process.env.EXTEND_CLASSIC_PEER))
      execFileSync(executable('DOTNET_ROOT', 'dotnet'), [process.env.EXTEND_CLASSIC_PEER, String(port)],
        { cwd: process.env.EXTEND_CLASSIC_HOME, timeout: 30000, stdio: 'inherit' })
      const changed = await b.get(key)
      assert.equal(changed.name, 'classic')
      assert.equal(changed.weight, 29)
      return 'classic'
    }
    return 'updated'
  } finally {
    await first.close()
    await second?.close()
  }
}

async function run (classes) {
  const jar = resolve(process.env.EXTEND_COHERENCE_JAR)
  const sha = createHash('sha256').update(readFileSync(jar)).digest('hex')
  assert.equal(sha, '1c973969ab3a469d4aa9d7a4d9a1d6841fb2063ff8766252160f19df6f6fa4cf')
  const fixtures = join(__dirname, 'java')
  const sources = readdirSync(fixtures).filter(n => n.endsWith('.java')).map(n => join(fixtures, n))
  const options = { stdio: 'inherit', timeout: 30000 }
  const java = executable('JAVA_HOME', 'bin/java')
  execFileSync(executable('JAVA_HOME', 'bin/javac'), ['-proc:none', '-encoding', 'UTF-8', '-cp', jar, '-d', classes, ...sources], options)
  execFileSync(java, ['-cp', jar, 'com.tangosol.io.pof.generator.PortableTypeGenerator', classes], options)
  const [proxy, cluster] = await ports()
  const peer = spawn(java, [
    '-Xmx384m', '-Djava.net.preferIPv4Stack=true', '-Dcoherence.localhost=127.0.0.1',
    '-Dcoherence.wka=127.0.0.1', '-Dcoherence.cluster=js-extend-' + randomUUID(),
    '-Dcoherence.clusterport=' + cluster, '-Dcoherence.cacheconfig=server.xml',
    '-Dcoherence.pof.config=pof.xml', '-Dcoherence.serializer=pof', '-Dproof.port=' + proxy,
    '-cp', [classes, fixtures, jar].join(delimiter), 'sample.Peer'
  ], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 90000, killSignal: 'SIGKILL' })
  const lines = createInterface({ input: peer.stdout })[Symbol.asyncIterator]()
  const closed = once(peer, 'close')
  try {
    assert.equal((await lines.next()).value, 'READY')
    const expected = await exercise(proxy)
    await require('./membership.cjs')(proxy)
    await require('./operations.cjs')(proxy)
    await require('./events.cjs')(proxy)
    peer.stdin.end(expected + '\n')
    assert.equal((await lines.next()).value, 'VERIFIED')
    assert.deepEqual(await closed, [0, null])
    console.log('PASS', process.version, 'CE 26.10', sha, 'Messaging 3 CacheService 1 NamedCache 11',
      'public POF presence, previous values, release, session isolation and Java readback:', expected, 'peer', peer.pid, 'exited 0')
  } finally {
    peer.stdin.end()
    await closed
  }
}

const classes = mkdtempSync(join(tmpdir(), 'js-extend-'))
run(classes).catch(err => {
  console.error(err)
  process.exitCode = 1
}).finally(() => rmSync(classes, { recursive: true, force: true }))
