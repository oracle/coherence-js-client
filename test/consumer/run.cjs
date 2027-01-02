/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { mkdirSync, readFileSync, readdirSync, realpathSync } = require('node:fs')
const { basename, delimiter, isAbsolute, join } = require('node:path')
const { createInterface } = require('node:readline')
const { fileURLToPath } = require('node:url')
const { ports } = require('./ports.cjs')

const home = process.env.JAVA_HOME
assert.ok(home && isAbsolute(home), 'Set JAVA_HOME to an absolute JDK 21 installation directory')
const java = realpathSync(join(home, 'bin/java'))
const javac = realpathSync(join(home, 'bin/javac'))
const classes = join(__dirname, 'classes')
const fixtures = join(__dirname, 'fixtures')
const qualified = process.env.JS_QUALIFIED_PAGES ? require('./qualified-pages.cjs')(process.env.JS_QUALIFIED_PAGES) : undefined
const jars = qualified ? qualified.map(p => realpathSync(p.path)) : readFileSync('classpath', 'utf8').trim().split(delimiter).map(p => realpathSync(p))
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex')

function verifyPackage () {
  assert.equal(realpathSync('.'), __dirname)
  const [pack] = JSON.parse(readFileSync('pack.json'))
  const path = join(__dirname, 'node_modules/@oracle/coherence')
  assert.equal(pack.name, '@oracle/coherence')
  assert.equal(require.resolve(pack.name), join(path, 'lib/index.js'))
  const hashes = new Map(JSON.parse(readFileSync('files.json')))
  const files = pack.files.map(f => f.path)
  assert.equal(hashes.size, files.length)
  for (const file of ['lib/index.d.ts', 'lib/index.js', 'lib/transport.js',
    'lib/internal/extend/session.js', 'lib/internal/extend/queues.js', 'lib/internal/extend/topics.js']) {
    assert.ok(files.includes(file), file)
  }
  for (const file of files) {
    assert.doesNotMatch(file, /^(test|node_modules|bin)\//)
    const installed = join(path, file)
    assert.equal(realpathSync(installed), installed)
    assert.equal(digest(installed), hashes.get(file), file)
  }
  console.log('PASS installed', process.version, pack.id, digest(pack.filename), files.length, 'files', path)
}

function compile () {
  const expected = qualified ? qualified.map(p => p.sha256 + '  ' + basename(p.path))
    : readFileSync(join(fixtures, 'ce26.10.sha256'), 'utf8').trim().split('\n')
  assert.equal(expected.length, 57)
  assert.deepEqual(jars.map(p => digest(p) + '  ' + basename(p)).sort(), expected.sort())
  mkdirSync(classes)
  const sources = readdirSync(fixtures).filter(n => n.endsWith('.java')).map(n => join(fixtures, n))
  const options = { stdio: 'inherit', timeout: 30000 }
  execFileSync(javac, ['-proc:none', '-encoding', 'UTF-8', '-cp', jars.join(delimiter),
    '-d', classes, ...sources], options)
  execFileSync(java, ['-cp', jars.find(p => /^coherence-[0-9]/.test(basename(p))),
    'com.tangosol.io.pof.generator.PortableTypeGenerator', classes], options)
}

// Check loaded providers, in addition to the available classpath.
function origins (log, version) {
  const jar = name => jars.find(p => new RegExp('^' + name + '-[0-9]').test(basename(p)))
  const expected = new Map([
    ['sample.ConsumerPeer', classes],
    ['sample.Parcel', classes],
    ['com.tangosol.io.pof.ConfigurablePofContext', jar('coherence')],
    ['com.tangosol.coherence.component.net.extend.messageFactory.NamedCacheFactory', jar('coherence')],
    ['com.oracle.coherence.io.json.JsonSerializer', jar('coherence-json')],
    ['com.oracle.coherence.grpc.proxy.NettyNamedCacheService', jar('coherence-grpc-proxy')],
    ['com.oracle.coherence.grpc.proxy.common.v0.NamedCacheService', jar('coherence-grpc-proxy-common')]
  ])
  if (version === 'v1') {
    expected.set('com.oracle.coherence.grpc.proxy.common.cache.NamedCacheProxyProtocol', jar('coherence-grpc-proxy-common'))
  }
  const seen = new Set()
  for (const line of readFileSync(log, 'utf8').split('\n')) {
    const [name, uri] = line.split(' source: ')
    if (!expected.has(name)) continue
    assert.equal(realpathSync(fileURLToPath(uri)), expected.get(name), name)
    seen.add(name)
  }
  assert.deepEqual(seen, new Set(expected.keys()))
}

async function run (version) {
  const [proxy, grpc, cluster] = await ports(0, 3)
  const log = 'classes-' + version + '.log'
  const peer = spawn(java, [
    '-Xlog:class+load=info:file=' + log + ':none',
    '-Xmx384m', '-Djava.net.preferIPv4Stack=true', '-Dcoherence.localhost=127.0.0.1',
    '-Dcoherence.wka=127.0.0.1', '-Dcoherence.cluster=js-mixed-' + randomUUID(),
    '-Dcoherence.clusterport=' + cluster, '-Dcoherence.cacheconfig=server.xml',
    '-Dcoherence.pof.config=pof.xml', '-Dcoherence.serializer=pof', '-Dproof.port=' + proxy,
    '-Dcom.oracle.coherence.grpc.services.proxy.v1.ProxyServiceGrpc.enabled=' + (version === 'v1'),
    '-Dcoherence.grpc.server.port=' + grpc, '-Dcoherence.grpc.server.address=127.0.0.1',
    '-cp', [classes, fixtures, ...jars].join(delimiter), 'sample.ConsumerPeer'
  ], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 120000, killSignal: 'SIGKILL' })
  const lines = createInterface({ input: peer.stdout })[Symbol.asyncIterator]()
  const closed = once(peer, 'close')
  try {
    assert.equal((await lines.next()).value, 'READY')
    await require('./client.cjs')(proxy, grpc, version, !!qualified)
    peer.stdin.end('verify\n')
    assert.equal((await lines.next()).value, 'VERIFIED')
    assert.deepEqual(await closed, [0, null])
    origins(log, version)
    console.log('PASS', qualified ? 'qualified paging snapshot' : 'CE 26.10', version, '57 JARs, provider origins and Java readback, peer', peer.pid, 'exited 0')
  } finally {
    peer.stdin.end()
    await closed
  }
}

async function main () {
  verifyPackage()
  compile()
  await run('v0')
  await run('v1')
}

main().catch(err => {
  console.error(err)
  process.exitCode = 1
})
