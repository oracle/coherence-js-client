/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { status } = require('@grpc/grpc-js')

async function until (probe, description) {
  const deadline = Date.now() + 15000
  do {
    const result = await probe()
    if (result) return result
    await delay(50)
  } while (Date.now() < deadline)
  assert.fail('Timed out waiting for ' + description)
}

function delivery (reader) {
  return until(() => reader.receive(), 'nonempty poll')
}

function check (row, value, position) {
  assert.equal(row.value, value)
  assert.equal(row.channel, 0)
  assert.equal(row.position.page + '/' + row.position.offset, position)
  assert.ok(row.timestamp.getTime() > 0)
}

async function commit (reader, row) {
  const result = await reader.commit(row)
  assert.ok(result.successful, result.status)
  assert.equal(result.channel, row.channel)
  assert.deepEqual(result.position, row.position)
}

async function independent (topic, positions) {
  assert.equal(await topic.getRemainingMessages('audit'), 2)
  const reader = await topic.createSubscriber({ group: 'audit' })
  const rows = [...await reader.receiveBatch(2)]
  if (rows.length === 1) rows.push(await reader.receive())
  assert.equal(rows.length, 2)
  check(rows[0], 'one', positions[0])
  check(rows[1], 'two', positions[1])
  await commit(reader, rows[1])
  assert.equal(await topic.getRemainingMessages('audit'), 0)
  await reader.close()
  assert.ok((await topic.getSubscriberGroups()).has('audit'))
  await topic.destroySubscriberGroup('audit')
  assert.deepEqual(await topic.getSubscriberGroups(), new Set(['python']))
}

// The unchanged Java witness uses "python" for its independent remaining count.
async function redelivery (topic, calls, java) {
  await topic.ensureSubscriberGroup('python')
  await topic.ensureSubscriberGroup('audit')
  const options = { group: 'python', completeOnEmpty: true }
  const reader = await topic.createSubscriber(options)
  const call = calls.at(-1)
  await reader.heartbeat()
  assert.equal(await reader.receive(), null)
  const positions = (await java('publish', topic.name)).split(' ')
  assert.equal(positions.length, 2)
  assert.notEqual(positions[0], positions[1])
  const first = await delivery(reader)
  check(first, 'one', positions[0])
  assert.equal(await topic.getRemainingMessages('python'), 2)
  await commit(reader, first)
  const second = await delivery(reader)
  check(second, 'two', positions[1])
  assert.equal(await java('remaining', topic.name), '1')
  call.cancelWithStatus(status.CANCELLED, 'interrupt uncommitted delivery')
  await until(() => reader.closed, 'retired subscriber')
  assert.ok(topic.active)
  const resumed = await topic.createSubscriber(options)
  assert.notEqual(calls.at(-1), call)
  await assert.rejects(resumed.commit(second), /this subscriber/)
  const again = await delivery(resumed)
  check(again, 'two', positions[1])
  await commit(resumed, again)
  assert.equal(await resumed.receive(), null)
  await commit(resumed, again)
  assert.equal(await java('remaining', topic.name), '0')
  assert.equal(await topic.getRemainingMessages('python'), 0)
  await independent(topic, positions)
  await topic.destroySubscriberGroup('python')
  assert.ok(resumed.closed && topic.active)
  assert.equal((await topic.getSubscriberGroups()).size, 0)
  return positions
}

async function assignment (topic, publisher) {
  const options = { group: 'workers', completeOnEmpty: true }
  const left = await topic.createSubscriber(options)
  assert.equal(await left.receive(), null)
  const all = new Set(Array.from({ length: publisher.channelCount }, (_, i) => i))
  assert.ok(all.size > 1)
  assert.deepEqual(await left.getOwnedChannels(), all)
  const right = await topic.createSubscriber(options)
  assert.equal(await right.receive(), null)
  await until(async () => {
    const [a, b] = await Promise.all([left.getOwnedChannels(), right.getOwnedChannels()])
    if (!a.size || !b.size || a.size + b.size !== all.size || new Set([...a, ...b]).size !== all.size) return false
    assert.deepEqual(new Set([...a, ...b]), all)
    return true
  }, 'disjoint channel assignment')
  await right.close()
  await until(async () => (await left.getOwnedChannels()).size === all.size, 'channel reassignment')
  assert.deepEqual(await left.getOwnedChannels(), all)
  await left.close()
  return all.size
}

async function blocking (topic, publisher) {
  const group = 'workers'
  const reader = await topic.createSubscriber({ group })
  const pending = reader.receive({ deadline: Date.now() + 15000 })
  assert.equal(await Promise.race([pending, delay(100, 'waiting')]), 'waiting')
  const result = await publisher.publish(false)
  assert.ok(result.successful)
  const row = await pending
  assert.equal(row.value, false)
  assert.deepEqual(row.position, result.statuses[0].position)
  await commit(reader, row)
  const controller = new AbortController()
  const cancelled = assert.rejects(reader.receive({ signal: controller.signal }), { name: 'AbortError' })
  await delay(100)
  controller.abort()
  await cancelled
  assert.ok(reader.closed && !publisher.closed)
  const fresh = await topic.createSubscriber({ group })
  const interrupted = assert.rejects(fresh.receive(), /closed/)
  await fresh.close()
  await interrupted
  await topic.destroySubscriberGroup(group)
  assert.ok(!publisher.closed)
}

async function anonymous (session) {
  // A fresh name keeps this control independent of durable group deletion.
  const topic = await session.getTopic(randomUUID())
  const reader = await topic.createSubscriber({ completeOnEmpty: true })
  const publisher = await topic.createPublisher()
  assert.equal(await reader.receive(), null)
  assert.equal((await topic.getSubscriberGroups()).size, 0)
  const result = await publisher.publish('')
  assert.ok(result.successful)
  const row = await delivery(reader)
  assert.equal(row.value, '')
  assert.deepEqual(row.position, result.statuses[0].position)
  assert.equal(await reader.receive(), null)
  await topic.release()
  assert.ok(reader.closed && publisher.closed)
  await (await session.getTopic(topic.name)).destroy()
}

module.exports = async function subscribers (observedSession, java) {
  const calls = []
  const session = observedSession(calls)
  try {
    const topic = await session.getTopic(randomUUID())
    const positions = await redelivery(topic, calls, java)
    await topic.destroy()
    const work = await session.getTopic(randomUUID())
    const publisher = await work.createPublisher()
    const channels = await assignment(work, publisher)
    await blocking(work, publisher)
    await work.destroy()
    assert.ok(publisher.closed)
    await anonymous(session)
    return { positions, redelivered: positions[1], channels, groups: 2, remaining: 0 }
  } finally {
    await session.close()
  }
}
