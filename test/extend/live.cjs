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
const { ExtendSession } = require('../../lib/internal/extend/session')
const { PofContext } = require('../../lib/pof-context')
const { PofFrame } = require('../../lib/pof-frame')
const { dataVersion, withChanges } = require('../../lib/pof-hierarchy')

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
const codec = new PofContext([
  { typeId: 10001, version: 0, ctor: Key, properties: [
    { index: 0, name: 'tenant', type: 'String' }, { index: 1, name: 'id', type: 'Long' }
  ] },
  { typeId: 8101, version: 1, portable: true, ctor: Asset, properties: [
    { index: 0, name: 'number', type: 'Long' }, { index: 1, name: 'name', type: 'String' }
  ] },
  { typeId: 8103, version: 2, portable: true, ctor: Parcel, properties: [
    { index: 0, name: 'insured', type: 'Boolean' }, { index: 1, name: 'weight', type: 'Integer' }
  ] }
])
const frame = value => new PofFrame(codec.serialize(value))

function executable (home, name) {
  const dir = process.env[home]
  assert.ok(dir && isAbsolute(dir), 'Set ' + home + ' to an absolute installation directory')
  return realpathSync(join(dir, process.platform === 'win32' ? name + '.exe' : name))
}

async function exercise (port) {
  const first = await ExtendSession.open(port, codec)
  let second
  try {
    second = await ExtendSession.open(port, codec)
    const [a, alias] = await Promise.all([first.ensure('parcels'), first.ensure('parcels')])
    assert.equal(alias, a)
    const b = await second.ensure('parcels')
    assert.notEqual(a, b)
    assert.equal(await a.lookup('missing'), undefined)
    assert.deepEqual((await a.lookup('nullable')).toBuffer(), codec.serialize(null))
    assert.deepEqual((await a.lookup('zero')).toBuffer(), codec.serialize(0))

    const key = Object.assign(new Key(), { tenant: 'shipment', id: 9000000001n })
    const original = (await a.lookup(key)).toBuffer()
    const parcel = codec.deserialize(original)
    assert.deepEqual(parcel, Object.assign(new Parcel(), {
      number: key.id, name: 'original', insured: true, weight: 12
    }))
    assert.deepEqual([8101, 8102, 8103].map(id => dataVersion(parcel, id)), [5, 5, 5])
    assert.deepEqual(codec.serialize(parcel), original)
    const edited = frame(withChanges(parcel, { name: 'updated', weight: 29 }))
    await a.put(key, edited)
    await a.put('js-null', frame(null))
    await a.remove('nullable')
    assert.equal(await b.lookup('nullable'), undefined)
    assert.deepEqual((await b.lookup('js-null')).toBuffer(), codec.serialize(null))

    await alias.release()
    await assert.rejects(a.lookup(key), /released/)
    const fresh = await first.ensure('parcels')
    assert.notEqual(fresh, a)
    await a.release()
    assert.deepEqual((await fresh.lookup(key)).toBuffer(), edited.toBuffer())
    first.close()
    await assert.rejects(fresh.lookup(key), /closed/)
    await b.put('written', frame('survived'))
    assert.deepEqual((await b.lookup(key)).toBuffer(), edited.toBuffer())

    // Optional independent older reader from the Go proof. It uses its own
    // relative POF config and the very same cache on this proxy.
    if (process.env.EXTEND_CLASSIC_PEER) {
      assert.ok(process.env.EXTEND_CLASSIC_HOME)
      assert.ok(isAbsolute(process.env.EXTEND_CLASSIC_PEER))
      execFileSync(executable('DOTNET_ROOT', 'dotnet'), [process.env.EXTEND_CLASSIC_PEER, String(port)],
        { cwd: process.env.EXTEND_CLASSIC_HOME, timeout: 30000, stdio: 'inherit' })
      const changed = codec.deserialize((await b.lookup(key)).toBuffer())
      assert.equal(changed.name, 'classic')
      assert.equal(changed.weight, 29)
      return 'classic'
    }
    return 'updated'
  } finally {
    first.close()
    second?.close()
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
    peer.stdin.end(expected + '\n')
    assert.equal((await lines.next()).value, 'VERIFIED')
    assert.deepEqual(await closed, [0, null])
    console.log('PASS', process.version, 'CE 26.10', sha, 'Messaging 3 CacheService 1 NamedCache 10',
      'POF presence, release, session isolation and Java readback:', expected, 'peer', peer.pid, 'exited 0')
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
