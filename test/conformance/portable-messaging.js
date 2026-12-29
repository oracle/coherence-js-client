/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { QueueType, Session } = require('../../lib')
const { AccountV1, v1 } = require('../pof/portable')

const scalars = [1, 1n, false, '']
const unknown = /Unregistered POF type ID 10002/

// The v1 reader must keep the unseen v2 currency on the edited instance.
function edit (account) {
  assert.ok(account instanceof AccountV1)
  assert.equal(account.owner, 'Ada')
  assert.equal(account.balance, 9007199254740993n)
  assert.equal(account.currency, undefined)
  account.balance++
  return account
}

async function queue (java, session, unregistered, kind) {
  const name = randomUUID()
  const q = await session.getQueue(name, kind)
  assert.equal(await java(kind + '-send', name), 'checked')
  const values = []
  for (const expected of scalars) {
    const value = await q.pollHead()
    assert.equal(value, expected)
    values.push(value)
  }
  const other = await unregistered.getQueue(name, kind)
  await assert.rejects(other.peekHead(), unknown)
  assert.equal(await other.size(), 1)
  await other.release()
  values.push(edit(await q.pollHead()))
  assert.equal(await q.pollHead(), null)
  if (kind === QueueType.Deque) {
    for (const value of values.toReversed()) assert.ok((await q.offerHead(value)).succeeded)
    assert.equal((await q.peekTail()).balance, 9007199254740994n)
  } else {
    for (const value of values) assert.ok((await q.offerTail(value)).succeeded)
  }
  assert.equal(await java(kind + '-verify', name), 'checked')
  assert.equal(await q.isEmpty(), true)
  await q.destroy()
}

function position (row) {
  return row.position.page + '/' + row.position.offset
}

async function receive (reader, expected) {
  const row = await reader.receive({ deadline: Date.now() + 15000 })
  assert.equal(row.channel, 0)
  assert.equal(position(row), expected)
  const result = await reader.commit(row)
  assert.ok(result.successful)
  assert.deepEqual(result.position, row.position)
  return row.value
}

async function fromJava (java, session, unregistered) {
  const name = randomUUID()
  const topic = await session.getTopic(name)
  const group = 'js'
  await topic.ensureSubscriberGroup(group)
  const positions = (await java('topic-send', name)).split(' ')
  assert.equal(positions.length, 5)
  assert.equal(new Set(positions).size, 5)
  const bare = await unregistered.getTopic(name)
  const reader = await bare.createSubscriber({ group })
  const values = []
  for (const expected of scalars) {
    const value = await receive(reader, positions[values.length])
    assert.equal(value, expected)
    values.push(value)
  }
  // A failed decode must not commit. Rejoin with the schema and check the exact position.
  await assert.rejects(reader.receive({ deadline: Date.now() + 15000 }), unknown)
  assert.ok(reader.closed && bare.active)
  assert.equal(await topic.getRemainingMessages(group), 1)
  const replacement = await topic.createSubscriber({ group })
  values.push(edit(await receive(replacement, positions[4])))
  assert.equal(await topic.getRemainingMessages(group), 0)
  await bare.release()
  await topic.destroy()
  return { positions, values }
}

async function toJava (java, session, values) {
  const topic = await session.getTopic(randomUUID())
  await topic.ensureSubscriberGroup('java')
  const publisher = await topic.createPublisher({ channel: 0 })
  await assert.rejects(publisher.publishBatch(['unsent', {}]), /Unregistered POF/)
  assert.equal(await topic.getRemainingMessages('java'), 0)
  const ack = await publisher.publishBatch(values)
  assert.ok(ack.successful)
  assert.equal(ack.channel, 0)
  assert.equal(ack.acceptedCount, values.length)
  const positions = ack.statuses.map(position)
  assert.equal(new Set(positions).size, values.length)
  assert.deepEqual((await java('topic-verify', topic.name)).split(' '), positions)
  assert.equal(await topic.getRemainingMessages('java'), 0)
  await topic.destroy()
  return positions
}

module.exports = async function portable (java, topics) {
  const session = new Session({ format: 'pof', pofTypes: [v1] })
  const unregistered = new Session({ format: 'pof' })
  try {
    const kinds = Object.values(QueueType)
    for (const kind of kinds) await queue(java, session, unregistered, kind)
    if (!topics) return { kinds }
    const { positions, values } = await fromJava(java, session, unregistered)
    return { kinds, received: positions, published: await toJava(java, session, values) }
  } finally {
    await Promise.all([session.close(), unregistered.close()])
  }
}
