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
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { createServer, connect } = require('node:net')
const { tmpdir } = require('node:os')
const { delimiter, join, resolve } = require('node:path')
const { createInterface } = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')
const { ports } = require('./ports.cjs')
const { Session, UncertainMutationError } = require('../../lib')

async function until (ready) {
  const signal = AbortSignal.timeout(10000)
  while (!await ready()) await delay(25, undefined, { signal })
}

// Connections are established sequentially. The most recent pair belongs
// to the child just created. Never inspect or change its payload.
async function relay (port) {
  const sockets = new Set()
  let latest
  const server = createServer(client => {
    const target = connect(port, '127.0.0.1')
    latest = target
    for (const socket of [client, target]) {
      sockets.add(socket)
      socket.on('error', () => socket.destroy())
      socket.on('close', () => {
        sockets.delete(socket)
        client.destroy()
        target.destroy()
      })
    }
    client.pipe(target).pipe(client)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: server.address().port,
    interrupt () { latest.destroy() },
    hold () {
      const target = latest
      target.unpipe()
      target.pause()
      return once(target, 'readable', { signal: AbortSignal.timeout(5000) })
    },
    async close () {
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(resolve))
    }
  }
}

async function input (session, proxy) {
  assert.equal(session.capabilities.negotiatedTopics, undefined)
  const [topic, alias] = await Promise.all([session.getTopic('from-java'), session.getTopic('from-java')])
  assert.equal(alias, topic)
  assert.deepEqual(session.capabilities.negotiatedTopics, { messaging: 3, topicService: 1, namedTopic: 1 })
  const first = await topic.createSubscriber({ group: 'js' })
  const row = await first.receive()
  assert.equal(row.value, 9007199254740997n)
  assert.equal(row.channel, 1)
  assert.ok(row.timestamp.getTime() > 0)
  proxy.interrupt()
  await until(() => first.closed)
  await assert.rejects(first.commit(row))
  assert.equal(await topic.getRemainingMessages('js'), 1)
  const next = await topic.createSubscriber({ group: 'js' })
  const again = await next.receive()
  assert.deepEqual(again, row)
  await assert.rejects(next.commit(row), TypeError)
  const reply = await next.commit(again)
  assert.equal(reply.successful, true)
  assert.equal(reply.channel, row.channel)
  assert.deepEqual(reply.position, row.position)
  await next.heartbeat()
  await next.close()
  const fresh = await topic.createSubscriber({ group: 'js', completeOnEmpty: true })
  assert.equal(await fresh.receive(), null)
  await topic.release()
  assert.ok(fresh.closed && topic.released)
  assert.equal(session.capabilities.negotiatedTopics, undefined)
  console.log('PASS Java Long, socket loss, exact redelivery, manual commit and empty restart')
}

async function output (session) {
  const topic = await session.getTopic('from-js')
  await topic.ensureSubscriberGroup('copy')
  assert.deepEqual(await topic.getSubscriberGroups(), new Set(['java', 'copy']))
  const pub = await topic.createPublisher({ channel: 1 })
  assert.equal(pub.channelCount, 3)
  assert.equal(typeof pub.publisherId, 'bigint')
  assert.ok(pub.maxBatchSize > 0n)
  await assert.rejects(pub.publish(1, { channel: 3 }), RangeError)
  const values = [9007199254740993n, 9007199254740995n]
  const publishing = pub.publishBatch(values)
  const closing = pub.close()
  const result = await publishing
  await closing
  assert.ok(result.successful && pub.closed)
  assert.equal(result.confirmedCount, 2)
  const reader = await topic.createSubscriber({ group: 'copy' })
  const rows = [...await reader.receiveBatch(2)]
  if (rows.length === 1) rows.push(await reader.receive())
  assert.deepEqual(rows.map(row => row.value), values)
  assert.deepEqual(rows.map(row => [row.channel, row.position]), result.statuses.map(s => [1, s.position]))
  assert.equal(await topic.getRemainingMessages('copy'), 2)
  assert.ok((await reader.commit(rows[1])).successful)
  await topic.destroySubscriberGroup('copy')
  assert.ok(reader.closed)
  assert.deepEqual(await topic.getSubscriberGroups(), new Set(['java']))
  await topic.release()
  console.log('PASS ordered JS batch, exact channel positions and independent groups')
}

async function lifecycle (first, second) {
  const topic = await first.getTopic('temporary')
  const remote = await second.getTopic('temporary')
  const destroyed = once(remote, 'destroyed', { signal: AbortSignal.timeout(10000) })
  const sub = await topic.createSubscriber()
  const pub = await topic.createPublisher()
  const result = await pub.publish(9007199254740999n)
  const row = await sub.receive()
  assert.equal(row.value, 9007199254740999n)
  assert.deepEqual(result.statuses[0].position, row.position)
  assert.ok((await sub.commit(row)).successful)
  await topic.destroy()
  assert.equal((await destroyed)[0], remote)
  assert.ok(topic.destroyed && remote.destroyed && sub.closed && pub.closed)
  console.log('PASS anonymous receive and cross-session destroy')
}

async function transfer (first, second) {
  const topic = await first.getTopic('transfer')
  const other = await second.getTopic('transfer')
  const options = { group: 'workers' }
  await topic.ensureSubscriberGroup(options.group)
  const original = await topic.createSubscriber(options)
  await until(async () => (await original.getOwnedChannels()).size === 3)
  const pub = await topic.createPublisher()
  const rows = []
  for (let channel = 0; channel < 3; ++channel) {
    const ack = await pub.publish(42 + channel, { channel })
    const row = await original.receive()
    assert.equal(row.channel, channel)
    assert.equal(row.value, 42 + channel)
    assert.deepEqual(row.position, ack.statuses[0].position)
    rows.push(row)
  }
  const successor = await other.createSubscriber(options)
  let moved
  await until(async () => {
    moved = await successor.getOwnedChannels()
    const kept = await original.getOwnedChannels()
    return moved.size > 0 && kept.size + moved.size === 3 && [...moved].every(ch => !kept.has(ch))
  })
  const received = new Set()
  for (let i = 0; i < moved.size; ++i) {
    const row = await successor.receive()
    received.add(row.channel)
    assert.deepEqual(row, rows[row.channel])
    assert.equal((await original.commit(rows[row.channel])).status, 'Unowned')
    assert.ok((await successor.commit(row)).successful)
  }
  assert.deepEqual(received, moved)
  await successor.close()
  await until(async () => (await original.getOwnedChannels()).size === 3)
  for (const ch of moved) assert.equal((await original.commit(rows[ch])).status, 'Unowned')
  await topic.destroySubscriberGroup(options.group)
  await Promise.all([topic.release(), other.release()])
  console.log('PASS group reassignment, redelivery and old receipt revocation after return')
}

async function cancel (session, proxy, ask) {
  const topic = await session.getTopic('held')
  const pub = await topic.createPublisher()
  const signal = new AbortController()
  const held = proxy.hold()
  const pending = assert.rejects(pub.publish(71n, { signal: signal.signal }),
    e => e instanceof UncertainMutationError && e.cause === signal.signal.reason)
  await held
  await ask('applied', 'APPLIED')
  signal.abort()
  await pending
  assert.ok(pub.closed && topic.active)
  const fresh = await topic.createPublisher()
  assert.ok((await fresh.publish(72n)).successful)
  assert.equal(await topic.getRemainingMessages('witness'), 2)
  await topic.release()
  assert.ok(fresh.closed)
  console.log('PASS applied publication with withheld reply, uncertain outcome and no replay')
}

async function exercise (port, mode, ask) {
  const proxy = await relay(port)
  const open = n => Session.connect({ transport: 'extend', address: '127.0.0.1:' + n,
    format: 'pof', plaintext: true, reconnect: true })
  let first, second
  try {
    first = await open(proxy.port)
    second = await open(port)
    const cache = first.getCache('alongside')
    await cache.set('active', 73n)
    if (mode === 'cancel') await cancel(first, proxy, ask)
    else {
      await input(first, proxy)
      await output(first)
      await lifecycle(first, second)
      await transfer(first, second)
    }
    assert.equal(await cache.get('active'), 73n)
    assert.equal(first.capabilities.generation, 1)
    assert.equal(await second.getCache('alongside').get('active'), 73n)
  } finally {
    await Promise.all([first?.close(), second?.close()])
    await proxy.close()
  }
}

const java = name => join(process.env.JAVA_HOME, 'bin', name)
const jar = resolve(process.env.EXTEND_COHERENCE_JAR)
const sha = createHash('sha256').update(readFileSync(jar)).digest('hex')
const fixtures = join(__dirname, 'topics')
async function run (classes, mode) {
  const [port, cluster] = await ports()
  const child = spawn(java('java'), [
    '-Xmx384m', '-Djava.net.preferIPv4Stack=true', '-Dcoherence.localhost=127.0.0.1',
    '-Dcoherence.wka=127.0.0.1', '-Dcoherence.cluster=js-topics-' + randomUUID(),
    '-Dcoherence.clusterport=' + cluster, '-Dcoherence.cacheconfig=server.xml',
    '-Dcoherence.serializer=pof', '-Dproof.port=' + port, '-cp', [classes, fixtures, jar].join(delimiter),
    'sample.TopicPeer', mode
  ], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 90000, killSignal: 'SIGKILL' })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const closed = once(child, 'close')
  async function ask (command, expected) {
    if (command) child.stdin.write(command + '\n')
    assert.equal((await lines.next()).value, expected)
  }
  try {
    await ask(null, 'READY')
    await exercise(port, mode, ask)
    await ask('topics', 'VERIFIED')
    assert.deepEqual(await closed, [0, null])
    console.log('PASS', process.version, 'CE 26.10', sha, 'Messaging 3 TopicService 1 NamedTopic 1', mode, 'peer', child.pid, 'exited 0')
  } finally {
    child.stdin.end()
    await closed
  }
}

async function main () {
  assert.equal(sha, '1c973969ab3a469d4aa9d7a4d9a1d6841fb2063ff8766252160f19df6f6fa4cf')
  const classes = mkdtempSync(join(tmpdir(), 'js-topics-'))
  try {
    execFileSync(java('javac'), ['-proc:none', '-encoding', 'UTF-8', '-cp', jar, '-d', classes,
      join(fixtures, 'TopicPeer.java')], { stdio: 'inherit', timeout: 30000 })
    await run(classes, 'exchange')
    await run(classes, 'cancel')
  } finally {
    rmSync(classes, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
