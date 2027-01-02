/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createHash, randomUUID } = require('node:crypto')
const { execFileSync, spawn } = require('node:child_process')
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { delimiter, join, resolve } = require('node:path')
const { createInterface } = require('node:readline')
const { ports } = require('./ports.cjs')
const { Session, UnsupportedOperationError } = require('../../lib')

// Stock artifacts follow Go #486 / Python #604; this peer also witnesses
// restricted membership and final storage after key/extracted-view repair.
const profiles = [
  ['14.1.1-0-29', 'EXTEND_COHERENCE_V10_JAR', 10, 'a8fd356687c41e3654edf6b549badbe1e93a6bc4d251d74438a731a71a6efa9a'],
  ['14.1.2-0-10', 'EXTEND_COHERENCE_V11_JAR', 11, '4353be734cad788209355a5f369e5551d5bbb43ec9d02d731791e0258063b403'],
  ['26.10', 'EXTEND_COHERENCE_JAR', 11, '1c973969ab3a469d4aa9d7a4d9a1d6841fb2063ff8766252160f19df6f6fa4cf']
]

async function run (classes, [version, env, namedCache, sha]) {
  assert.ok(process.env[env], 'Set ' + env)
  const jar = resolve(process.env[env])
  assert.equal(createHash('sha256').update(readFileSync(jar)).digest('hex'), sha)
  const fixtures = join(__dirname, 'readiness')
  const java = join(process.env.JAVA_HOME, 'bin/java')
  execFileSync(join(process.env.JAVA_HOME, 'bin/javac'), ['-proc:none', '-cp', jar, '-d', classes,
    join(fixtures, 'ReadyPeer.java')], { stdio: 'inherit', timeout: 30000 })
  const [proxy, cluster] = await ports()
  const peer = spawn(java, [
    '-Xmx384m', '-Djava.net.preferIPv4Stack=true', '-Dcoherence.localhost=127.0.0.1',
    '-Dcoherence.wka=127.0.0.1', '-Dcoherence.cluster=js-ready-' + randomUUID(),
    '-Dcoherence.clusterport=' + cluster, '-Dcoherence.cacheconfig=readiness.xml',
    '-Dcoherence.serializer=pof', '-Dproof.port=' + proxy,
    '-cp', [classes, fixtures, jar].join(delimiter), 'sample.ReadyPeer'
  ], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 60000, killSignal: 'SIGKILL' })
  const closed = once(peer, 'close')
  const lines = createInterface({ input: peer.stdout })[Symbol.asyncIterator]()
  let session
  try {
    assert.equal((await lines.next()).value, 'READY')
    const discriminator = (await lines.next()).value.split(' ')
    assert.equal(discriminator[0], 'KEYS')
    assert.equal(discriminator.length, 3)
    session = await Session.connect({ transport: 'extend', format: 'pof', plaintext: true, address: '127.0.0.1:' + proxy })
    const capabilities = session.capabilities
    assert.deepEqual(capabilities.negotiated, { messaging: 3, cacheService: 1, namedCache })
    const available = session.getCache('available')
    const empty = session.getMap('no-storage')
    for (const cache of [available, empty]) {
      if (namedCache === 10) await assert.rejects(cache.ready, UnsupportedOperationError)
      else assert.equal(await cache.ready, cache === available)
    }
    // The intentionally ownerless channel is only a readiness control.
    // Retire it before the longer membership/listener qualification.
    await empty.release()
    assert.equal(await available.get('key'), 42)
    assert.equal(await available.set('key', 43), 42)
    assert.equal(await available.get('key'), 43)
    assert.deepEqual(session.capabilities, capabilities)
    await require('./restricted-keys.cjs')(session, proxy, discriminator.slice(1))
    await available.release()
    await assert.rejects(available.ready, /released/)
    const fresh = session.getCache('available')
    assert.notEqual(fresh, available)
    if (namedCache === 11) assert.equal(await fresh.ready, true)
    assert.equal(await fresh.get('key'), 43)
    await session.close()
    peer.stdin.end('verify\n')
    assert.equal((await lines.next()).value, 'VERIFIED')
    assert.deepEqual(await closed, [0, null])
    console.log('PASS readiness', process.version, 'CE', version, sha, 'NamedCache', namedCache,
      'storage and no-storage, ordinary read/write, release/reacquire, Java readback; peer', peer.pid, 'exited 0')
  } finally {
    await session?.close()
    peer.stdin.end()
    await closed
  }
}

const classes = mkdtempSync(join(tmpdir(), 'js-extend-ready-'))
;(async () => { for (const profile of profiles) await run(classes, profile) })()
  .catch(error => { console.error(error); process.exitCode = 1 })
  .finally(() => rmSync(classes, { recursive: true, force: true }))
