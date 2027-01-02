/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { mkdtempSync, readdirSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { delimiter, join, resolve } = require('node:path')
const { createInterface } = require('node:readline')
const { ports } = require('./ports.cjs')
const { relay } = require('./relay.cjs')
const { Session, QueueType, UnsupportedOperationError, UncertainMutationError } = require('../../lib')

class Key {
  tenant
  id
}
const pofTypes = [{ typeId: 10001, version: 0, ctor: Key, properties: [
  { index: 0, name: 'tenant', type: 'String' }, { index: 1, name: 'id', type: 'Long' }
] }]
const verifiedQueues = [
  ...['fifo', 'records', 'bounded', 'life', 'held', 'ordinary', 'paged'].map(name => ({ name, type: QueueType.FIFO })),
  { name: 'δ-billing', type: QueueType.Deque },
  { name: 'expiry', type: QueueType.FIFO, expiry: true }
]

async function exchange (session, ask) {
  // Deliberately incorrect declarations must fail without modifying storage.
  for (const name of ['ordinary', 'paged']) await assert.rejects(session.getQueue(name), UnsupportedOperationError)
  const [fifo, alias] = await Promise.all([session.getQueue('fifo'), session.getQueue('fifo')])
  assert.equal(alias, fifo)
  assert.equal(await fifo.peekHead(), 9007199254740993n)
  assert.deepEqual(await fifo.offerTail(9007199254740995n), { succeeded: true, index: 1n })
  const deque = await session.getDeque('δ-billing')
  assert.equal(await session.getQueue(deque.name, QueueType.Deque), deque)
  assert.deepEqual(await deque.offerHead(9007199254740997n), { succeeded: true, index: -1n })
  assert.deepEqual(await deque.offerTail(9007199254740999n), { succeeded: true, index: 1n })
  assert.equal(await deque.peekTail(), 9007199254740999n)
  const records = await session.getQueue('records')
  const key = await records.pollHead()
  assert.deepEqual(key, Object.assign(new Key(), { tenant: 'queue', id: 9007199254740993n }))
  key.id += 2n
  assert.ok((await records.offerTail(key)).succeeded)
  const bounded = await session.getQueue('bounded')
  assert.deepEqual(await bounded.offerTail('x'.repeat(8192)), { succeeded: false, reason: 'capacity' })
  assert.ok((await bounded.offerTail('javascript')).succeeded)
  await ask('ordered')
  assert.equal(await bounded.pollHead(), null)
  assert.equal(await fifo.pollHead(), 9007199254740995n)
  assert.equal(await fifo.peekHead(), null)
  assert.equal(await fifo.pollHead(), null)
  assert.equal(await deque.pollHead(), 71n)
  assert.equal(await deque.pollTail(), 42n)
  assert.equal(await deque.size(), 1)
  await deque.clear()
  assert.ok(await deque.isEmpty())
  assert.equal(await deque.pollTail(), null)
  for (const value of [0, false, '']) {
    assert.ok((await fifo.offerTail(value)).succeeded)
    assert.equal(await fifo.pollHead(), value)
  }
  console.log('PASS Java and JS queue order, signed indexes, records, capacity, empty and index refusals')
}

async function expiry (session, ask) {
  const queue = await session.getQueue('expiry')
  for (const [id, value, ttl] of [[0n, 86n, 1000], [1n, 88n, 0], [2n, 87n, -1]]) {
    assert.deepEqual(await queue.offerTailWithExpiry(value, ttl), { succeeded: true, index: id })
  }
  // Java observes the actual backing key expire before either peer peeks.
  await ask('short')
  assert.equal(await queue.peekHead(), 88n)
  await ask('default')
  assert.equal(await queue.pollHead(), 87n)
  assert.ok(await queue.isEmpty())
  console.log('PASS positive, cache-default and never TTL with Java backing key checks')
}

async function lifecycle (first, second, ask) {
  const original = await first.getQueue('life')
  const other = await second.getQueue('life')
  assert.ok((await original.offerTail(102n)).succeeded)
  await original.release()
  const current = await first.getQueue('life')
  await original.release()
  assert.equal(await current.peekHead(), 102n)
  assert.equal(await other.peekHead(), 102n)
  const watch = (queue, event) => once(queue, event, { signal: AbortSignal.timeout(10000) })
  const truncated = watch(current, 'truncated')
  await ask('truncate')
  assert.equal((await truncated)[0], current)
  assert.ok(await current.isEmpty())
  const destroyed = watch(other, 'destroyed')
  await current.destroy()
  assert.equal((await destroyed)[0], other)
  assert.ok(current.destroyed && other.destroyed)
  await ask('provision')
  const fresh = await first.getQueue('life')
  await current.release()
  assert.equal(await fresh.pollHead(), 103n)
  console.log('PASS independent release, external truncate, cross-session destroy and reprovision')
}

async function cancel (session, proxy, ask) {
  for (const operation of ['offered', 'polled']) {
    const queue = await session.getQueue('held')
    const control = new AbortController()
    const options = { signal: control.signal }
    const held = proxy.hold()
    const pending = assert.rejects(operation === 'offered' ? queue.offerTail(77n, options) : queue.pollHead(options),
      err => err instanceof UncertainMutationError && err.cause === control.signal.reason)
    await held
    await ask(operation)
    control.abort()
    await pending
    assert.ok(queue.released)
  }
  const fresh = await session.getQueue('held')
  assert.equal(await fresh.size(), 1)
  assert.equal(await fresh.peekHead(), 78n)
  console.log('PASS independently applied offer and poll, withheld replies, uncertain outcomes and no replay')
}

async function exercise (port, ask) {
  const proxy = await relay(port)
  const open = n => Session.connect({ transport: 'extend', address: '127.0.0.1:' + n,
    format: 'pof', plaintext: true, reconnect: true, verifiedQueues, pofTypes })
  let first, second
  try {
    first = await open(proxy.port)
    second = await open(port)
    const cache = first.getCache('alongside')
    await cache.set('live', 42n)
    await exchange(first, ask)
    await expiry(first, ask)
    await lifecycle(first, second, ask)
    await cancel(first, proxy, ask)
    assert.equal(await cache.get('live'), 42n)
    assert.equal(first.capabilities.generation, 1)
  } finally {
    await Promise.all([first?.close(), second?.close()])
    await proxy.close()
  }
}

const java = name => join(process.env.JAVA_HOME, 'bin', name)
const jar = resolve(process.env.EXTEND_COHERENCE_JAR)
const sha = createHash('sha256').update(readFileSync(jar)).digest('hex')
const fixtures = join(__dirname, 'queues')
const models = join(__dirname, 'java')
async function run (classes) {
  const [port, cluster] = await ports()
  const child = spawn(java('java'), [
    '-Xmx384m', '-Djava.net.preferIPv4Stack=true', '-Dcoherence.localhost=127.0.0.1',
    '-Dcoherence.wka=127.0.0.1', '-Dcoherence.cluster=js-queues-' + randomUUID(),
    '-Dcoherence.clusterport=' + cluster, '-Dcoherence.cacheconfig=server.xml',
    '-Dcoherence.pof.config=pof.xml', '-Dcoherence.serializer=pof', '-Dproof.port=' + port,
    '-cp', [classes, fixtures, models, jar].join(delimiter), 'sample.QueuePeer'
  ], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 90000, killSignal: 'SIGKILL' })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const closed = once(child, 'close')
  async function ask (command, expected = 'QUEUE') {
    if (command) child.stdin.write(command + '\n')
    assert.equal((await lines.next()).value, expected)
  }
  try {
    await ask()
    await exercise(port, ask)
    await ask('finish', 'QUEUES VERIFIED')
    assert.deepEqual(await closed, [0, null])
    console.log('PASS', process.version, 'CE 26.10', sha, 'queues peer', child.pid, 'exited 0')
  } finally {
    child.stdin.end()
    await closed
  }
}

async function main () {
  assert.equal(sha, '1c973969ab3a469d4aa9d7a4d9a1d6841fb2063ff8766252160f19df6f6fa4cf')
  const classes = mkdtempSync(join(tmpdir(), 'js-queues-'))
  try {
    const sources = readdirSync(models).filter(f => f.endsWith('.java')).map(f => join(models, f))
    const options = { stdio: 'inherit', timeout: 30000 }
    execFileSync(java('javac'), ['-proc:none', '-encoding', 'UTF-8', '-cp', jar, '-d', classes,
      ...sources, join(fixtures, 'QueuePeer.java')], options)
    execFileSync(java('java'), ['-cp', jar, 'com.tangosol.io.pof.generator.PortableTypeGenerator', classes], options)
    await run(classes)
  } finally {
    rmSync(classes, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
