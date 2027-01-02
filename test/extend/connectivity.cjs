/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { createHash, randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { execFileSync, spawn } = require('node:child_process')
const { mkdtempSync, readFileSync, rmSync, copyFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { resolve, join, delimiter } = require('node:path')
const { createInterface } = require('node:readline')
const { createServer, connect } = require('node:net')
const { setTimeout: delay } = require('node:timers/promises')
const { Session, event, Filters, ExtendProxyNotFoundError, UncertainMutationError } = require('../../lib')
const { ports } = require('./ports.cjs')
const jar = resolve(process.env.EXTEND_COHERENCE_JAR)
const java = name => join(process.env.JAVA_HOME, 'bin', name)
const address = port => '127.0.0.1:' + port

function prepare (cwd) {
  const sha = createHash('sha256').update(readFileSync(jar)).digest('hex')
  assert.equal(sha, '1c973969ab3a469d4aa9d7a4d9a1d6841fb2063ff8766252160f19df6f6fa4cf')
  const run = (program, ...args) => execFileSync(program, args, { cwd, timeout: 30000 })
  const keytool = (...args) => run(java('keytool'), ...args, '-storepass', 'test-only', '-storetype', 'PKCS12')
  copyFileSync(join(__dirname, 'routing/routing.xml'), join(cwd, 'routing.xml'))
  run(java('javac'), '-proc:none', '-cp', jar, '-d', cwd, join(__dirname, 'routing/Routing.java'))
  keytool('-genkeypair', '-alias', 'server', '-keyalg', 'EC', '-dname', 'CN=extend.test',
    '-ext', 'SAN=dns:extend.test,dns:localhost', '-keystore', 'server.p12')
  keytool('-exportcert', '-alias', 'server', '-keystore', 'server.p12', '-rfc', '-file', 'server.pem')
  run('openssl', 'req', '-new', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'extendedKeyUsage=clientAuth',
    '-days', '1', '-keyout', 'client.key', '-out', 'client.pem')
  keytool('-importcert', '-noprompt', '-alias', 'client', '-keystore', 'trust.p12', '-file', 'client.pem')
  const read = name => readFileSync(join(cwd, name))
  return { serverName: 'extend.test', ca: read('server.pem'), cert: read('client.pem'), key: read('client.key') }
}

async function bounded (promise, label, ms = 30000) {
  const stop = new AbortController()
  const timer = delay(ms, null, { signal: stop.signal }).then(() => { throw new Error('Timed out: ' + label) })
  try { return await Promise.race([promise, timer]) } finally { stop.abort() }
}

async function start (cwd, cluster, ns, port, storage, cleanup) {
  const child = spawn(java('java'), ['-Xmx256m', '-Djava.net.preferIPv4Stack=true',
    '-Dcoherence.localhost=127.0.0.1', '-Dcoherence.wka=127.0.0.1',
    '-Dcoherence.cluster=' + cluster, '-Dcoherence.clusterport=' + ns,
    '-Dcoherence.cacheconfig=routing.xml', '-Dcoherence.serializer=pof',
    '-Dcoherence.distributed.localstorage=' + storage, '-Dproof.port=' + port,
    '-cp', cwd + delimiter + jar, 'sample.Routing'
  ], { cwd, stdio: ['pipe', 'pipe', 'inherit'] })
  const exit = once(child, 'close')
  let stopped = false
  const stop = async (kill = false) => {
    if (stopped) return
    if (kill) child.kill('SIGKILL')
    else child.stdin.end()
    try {
      const result = await bounded(exit, 'Java exit')
      assert.deepEqual(result, kill ? [null, 'SIGKILL'] : [0, null])
      console.log('Java proxy', port, 'pid', child.pid, 'exit', kill ? 'SIGKILL' : 0)
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
      await exit
      stopped = true
    }
  }
  cleanup.push(stop)
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function command (text) {
    if (text) child.stdin.write(text + '\n')
    const response = await bounded(lines.next(), 'Java ' + (text || 'startup'))
    assert.equal(response.value, text ? 'OK' : 'READY')
  }
  await command()
  return { command, stop }
}

// Relay opaque TLS records. Pause the downstream direction only after
// obtaining a cache channel and require independent readback before abort.
async function uncertain (port, open, observer) {
  const sockets = new Set()
  let hold = false
  const reply = Promise.withResolvers()
  const relay = createServer(client => {
    const proxy = connect(port, '127.0.0.1')
    for (const socket of [client, proxy]) {
      sockets.add(socket)
      socket.on('error', () => socket.destroy())
      socket.on('close', () => {
        sockets.delete(socket)
        client.destroy()
        proxy.destroy()
      })
    }
    client.pipe(proxy)
    proxy.on('data', data => {
      if (hold) reply.resolve()
      else client.write(data)
    })
  })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  let session
  try {
    session = await open(address(relay.address().port))
    const cache = session.getMap('routes')
    assert.equal(await cache.get('key'), 42)
    hold = true
    const cancel = new AbortController()
    const pending = assert.rejects(cache.set('unconfirmed', 77, 0, cancel.signal), err =>
      err instanceof UncertainMutationError && err.cause === cancel.signal.reason)
    await bounded(reply.promise, 'held mutation reply', 5000)
    assert.equal(await observer.get('unconfirmed'), 77)
    cancel.abort()
    await pending
    assert.equal(session.capabilities.negotiated, undefined)
    assert.equal(await observer.set('unconfirmed', 78), 77)
    hold = false
    assert.equal(await cache.get('unconfirmed'), 78)
    assert.equal(session.capabilities.generation, 2)
    console.log('TLS reply held, committed 77, canceled, later value 78 preserved')
  } finally {
    await session?.close()
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => relay.close(resolve))
  }
}

function check (s, port, generation) {
  assert.equal(s.capabilities.endpoint, address(port))
  assert.equal(s.capabilities.generation, generation)
  assert.deepEqual(s.capabilities.negotiated, { messaging: 3, cacheService: 1, namedCache: 11 })
  assert.equal(s.capabilities.deployment, 'unknown')
}

async function observeRecovery (session, observer, port) {
  const key = 'recovery-' + port
  const cache = session.getCache('routes')
  const current = new event.MapListener({ priming: true })
  const removed = new event.MapListener({ priming: true })
  const updates = []
  const retired = []
  const states = []
  current.on('update', e => updates.push([e.priming, e.newValue]))
  removed.on('update', e => retired.push(e.newValue))
  current.on(event.ListenerLifecycleEvent.RESET, () => states.push('reset'))
  current.on(event.ListenerLifecycleEvent.READY, () => states.push('ready'))
  await observer.set(key, 1)
  await cache.addMapListener(current, key)
  await cache.addMapListener(removed, key)
  const near = await cache.near()
  const view = await cache.view(Filters.always())
  assert.equal(await near.get(key), 1)
  assert.equal(view.get(key), 1)
  assert.deepEqual(updates, [[true, 1]])
  assert.deepEqual(retired, [1])
  await cache.removeMapListener(removed, key)
  const gap = Promise.withResolvers()
  session.once(event.SessionLifecycleEvent.DISCONNECTED, () => {
    gap.resolve([near.stats.residentEntries, view.ready])
  })
  return async () => {
    assert.deepEqual(await bounded(gap.promise, 'withdrawal on disconnect', 15000), [0, false])
    const signal = AbortSignal.timeout(15000)
    // The write can race subscription recovery. Verify eventual convergence
    // independently of which value the recovery prime observed.
    await observer.set(key, 2)
    while (!view.ready || view.get(key) !== 2 || !states.includes('ready') ||
      updates.filter(([prime]) => prime).length < 2) await delay(20, null, { signal })
    assert.equal(session.getMap('routes'), cache)
    assert.equal(await near.get(key), 2)
    await observer.set(key, 3)
    while (!view.ready || view.get(key) !== 3 || updates.at(-1)[1] !== 3 ||
      near.stats.residentEntries) await delay(20, null, { signal })
    assert.deepEqual(updates.at(-1), [false, 3])
    assert.deepEqual(retired, [1])
    assert.equal(states[0], 'reset')
    assert.equal(states.at(-1), 'ready')
    assert.ok(view.metrics.resyncCount >= 1)
    assert.equal(await near.get(key), 3)
    await cache.removeMapListener(current, key)
    await view.close()
    await near.close()
    console.log('PASS Extend active-only priming, ACK, front and view recovery from', port)
  }
}

async function run (cwd, cleanup) {
  const tls = prepare(cwd)
  const [ns, a, b, c] = await ports(0, 4)
  const cluster = 'js-route-' + randomUUID()
  const discovery = 'coherence:///' + address(ns) + '/' + cluster
  const first = await start(cwd, cluster, ns, a, true, cleanup)
  const options = { transport: 'extend', format: 'pof', scope: 'tenant', proxy: 'SecureProxy', tls, reconnect: true }
  const open = async (target, extra) => {
    const session = await Session.connect({ ...options, address: target, ...extra })
    cleanup.push(() => session.close())
    return session
  }
  const direct = await open(address(a))
  check(direct, a, 1)
  const observer = direct.getMap('routes')
  await observer.set('key', 42)
  await first.command('verify')
  const found = await open(discovery)
  check(found, a, 1)
  assert.equal(found.scope, 'tenant')
  assert.equal(await found.getCache('routes').get('key'), 42)
  await assert.rejects(open(discovery, { proxy: 'Missing' }), ExtendProxyNotFoundError)
  await assert.rejects(open(discovery + '-wrong'))
  for (const bad of [{ ...tls, serverName: 'wrong.test' }, { ...tls, ca: tls.cert },
    { serverName: tls.serverName, ca: tls.ca }]) {
    await assert.rejects(open(address(a), { tls: bad }))
  }
  const subject = readFileSync(join(cwd, 'subject.pof'))
  await assert.rejects(open(discovery, { scope: undefined, proxy: 'tenant:SecureProxy', identityToken: subject }),
    err => !/Subject|Exception|token/i.test(err.message))
  console.log('Scoped NameService, mTLS, trust, authority, cluster and Subject refusal passed')
  await uncertain(a, open, observer)
  for (const [port, abrupt] of [[b, false], [c, true]]) {
    const second = await start(cwd, cluster, ns, port, false, cleanup)
    await first.command('2')
    await second.command('2')
    const redirected = await open(address(a))
    const client = await open(discovery)
    const handle = client.getMap('routes')
    check(redirected, port, 1)
    check(client, port, 1)
    assert.equal(await handle.get('key'), 42)
    // Keep the original, lazy foreground reconnect assertions independent
    // of subscription recovery, which can itself open the next connection.
    const listening = await open(discovery)
    check(listening, port, 1)
    const verify = await observeRecovery(listening, observer, port)
    const original = Buffer.from(tls.ca)
    tls.ca.fill(0)
    await second.stop(abrupt)
    await first.command('1')
    const deadline = AbortSignal.timeout(10000)
    while (client.capabilities.endpoint || redirected.capabilities.endpoint) await delay(20, null, { signal: deadline })
    assert.equal(client.closed, false)
    assert.equal(client.getCache('routes'), handle)
    assert.deepEqual(await Promise.all([handle.get('key'), handle.get('key')]), [42, 42])
    assert.equal(await redirected.getMap('routes').get('key'), 42)
    check(client, a, 2)
    check(redirected, a, 2)
    check(direct, a, 1)
    assert.equal(await observer.get('key'), 42)
    await verify()
    assert.equal(listening.capabilities.endpoint, direct.capabilities.endpoint)
    await listening.close()
    original.copy(tls.ca)
    await client.close()
    await redirected.close()
    console.log('Recovered', abrupt ? 'abrupt' : 'graceful', port, 'to', a, 'generation 2')
  }
  await first.command('verify')
}

async function main () {
  const cwd = mkdtempSync(join(tmpdir(), 'js-extend-'))
  const cleanup = []
  try {
    await run(cwd, cleanup)
  } finally {
    const errors = []
    for (const close of cleanup.reverse()) {
      try { await close() } catch (err) { errors.push(err) }
    }
    rmSync(cwd, { recursive: true, force: true })
    if (errors.length) throw new AggregateError(errors, 'Peer cleanup failed')
  }
  console.log('PASS', process.version, 'CE 26.10 native Extend routing and recovery')
}
main().catch(err => { console.error(err); process.exitCode = 1 })
