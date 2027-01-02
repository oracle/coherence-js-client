/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { PofContext } = require('../../lib/pof-context')
const { PofSerializer } = require('../../lib/pof')
const p = require('../../lib/internal/extend/protocol')
const codec = new PofContext()
const hex = text => Buffer.from(text, 'hex')

// Java replies recorded by the CE 26.10 Go proof. Includes the channel ID.
const handshake = hex('0000040042010357020e000042bbfa8896da680141b4f096aa090241ebeed3230341acc5b5d3080441b3e1ddac0f0541c5c88a920e0641ed80c7f40c400e000042bcfa8896da680141baf494c50a024197def6e80f0341978ce0f0070441f9a49ae7050541facaf0d90e0641ec80c7f40c4040')
const key = codec.serialize('k')

test('open offers exactly fixed Messaging/service and cache 11–10 ranges and accepts the pre-negotiation v4 factory', () => {
  const open = p.openConnection(1n)
  const body = new p.FrameReader().push(open.bytes)
  assert.equal(body[0], 0)
  const record = new PofSerializer().deserializeRaw(body.subarray(1))
  assert.equal(record.typeId, 1)
  assert.equal(record.version, 3)
  assert.deepEqual(record.fields[3][1].value.map(([k, v]) => [k.value, v.value]), [
    ['MessagingProtocol', [3, 3]], ['CacheServiceProtocol', [1, 1]], ['NamedCacheProtocol', [11, 10]]
  ])
  open.read(handshake)
  for (const i of [2, 8, 9, handshake.length - 1]) {
    const bad = Buffer.from(handshake)
    bad[i]++
    assert.throws(() => open.read(bad))
  }
})

test('one reply in arbitrary chunks, strict lengths and no unsolicited suffix', () => {
  const bytes = p.openConnection(1n).bytes
  for (let i = 1; i < bytes.length; ++i) {
    const reader = new p.FrameReader()
    assert.equal(reader.push(bytes.subarray(0, i)), undefined)
    assert.deepEqual(reader.push(bytes.subarray(i)), bytes.subarray(2))
  }
  const fragmented = new p.FrameReader()
  for (const b of bytes.subarray(0, -1)) assert.equal(fragmented.push(Buffer.of(b)), undefined)
  assert.deepEqual(fragmented.push(bytes.subarray(-1)), bytes.subarray(2))
  // A length of 16 MiB is valid but still needs a body.
  assert.equal(new p.FrameReader().push(hex('80808010')), undefined)
  for (const bad of ['00', '40', '8100', '81808010', '8080808010', '010000']) {
    assert.throws(() => new p.FrameReader().push(hex(bad)))
  }
})

test('channel URI and acceptance must match the exact NamedCache channel', () => {
  const ensure = p.ensureCache(7, 3n, 'test')
  function uri (name) {
    return Buffer.concat([hex('070001004203034e'), Buffer.of(name.length), Buffer.from(name), hex('40')])
  }
  assert.equal(ensure.read(uri('channel:123#NamedCacheProtocol')), 123)
  for (const n of ['0', '-1', '01', '+2', ' 3', '2147483648']) {
    assert.throws(() => ensure.read(uri('channel:' + n + '#NamedCacheProtocol')))
  }
  assert.throws(() => ensure.read(uri('channel:1#TopicServiceProtocol')))
  assert.throws(() => p.acceptChannel(4n, 7).read(hex('000e0400420403410840')))
  assert.throws(() => p.openService(2n).read(hex('000c0400420203410040')))
  assert.equal(p.closeChannel(7).toString('hex'), '0700140300410740')
})

test('application Binary carries external POF, control records have no external marker', () => {
  assert.equal(p.lookup(7, 5n, key).bytes.toString('hex'), '1007150a0042050157014c04154e016b40')
  assert.equal(p.put(7, 6n, key, codec.serialize(null)).bytes.toString('hex'), '1507050a004206014c04154e016b024c021564046140')
  assert.equal(p.remove(7, 7n, key).bytes.toString('hex'), '1007060a004207014c04154e016b026140')
})

test('Java singleton replies distinguish absent, zero and mapped null, reject truncation and trailing bytes', () => {
  const ch = 474565548
  for (const [req, reply, expected] of [
    [p.lookup(ch, 5n, codec.serialize('missing')), 'acaecac403000a004205035b0040', undefined],
    [p.lookup(ch, 6n, codec.serialize('zero')), 'acaecac403000a004206035b014c07154e047a65726f4c0315410040', codec.serialize(0)],
    [p.lookup(ch, 7n, codec.serialize('nullable')), 'acaecac403000a004207035b014c0b154e086e756c6c61626c654c02156440', codec.serialize(null)],
    [p.remove(ch, 8n, key), 'acaecac403000a004208036440', undefined]
  ]) {
    const body = hex(reply)
    assert.deepEqual(req.read(body)?.toBuffer(), expected)
    for (let i = 0; i < body.length; ++i) assert.throws(() => req.read(body.subarray(0, i)))
    assert.throws(() => req.read(Buffer.concat([body, Buffer.of(0)])))
  }
})

test('reject mismatched channel, message, version, correlation, result shape and key identity', () => {
  const header = '07000a00420103'
  const row = '4c04154e016b4c021564'
  const read = p.lookup(7, 1n, key).read
  for (const bad of [
    '08000a004201035b0040', '07010a004201035b0040', '070009004201035b0040', '07000a004202035b0040',
    '07000a004101035b0040', '07000a00420140', header + '6440', header + '5b02' + row + row + '40',
    header + '5b014c04154e01614c02156440', header + '5b014c04154e016b6440',
    header + '5b014c04154e016b4c02006440', header + '5b014c04154e016b4c7f156440'
  ]) assert.throws(() => read(hex(bad)), bad)
  assert.throws(() => read(hex('07000a0042010161036440')), /peer rejected/)
  assert.throws(() => p.remove(7, 1n, key).read(hex(header + '5b0040')))
})

test('Put and Remove return the actual previous Binary, including POF null', () => {
  for (const req of [p.put(7, 1n, key, codec.serialize('v')), p.remove(7, 1n, key)]) {
    const reply = data => req.read(hex('07000a00420103' + data + '40'))
    assert.equal(reply('64'), null)
    assert.deepEqual(reply('4c021564').toBuffer(), codec.serialize(null))
    assert.deepEqual(reply('4c03154100').toBuffer(), codec.serialize(0))
    for (const bad of ['4c00', '4c020064', '4101', '5b00']) assert.throws(() => reply(bad))
  }
})
