#!/usr/bin/env node
/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Run each operation in a fresh session against the same disposable cache.
// node test/pof/live.js HOST PORT CACHE put|overwrite|get|putall|getall
const assert = require('node:assert/strict')
const { InterceptingCall } = require('@grpc/grpc-js')
const { Session } = require('../../lib')
const { Account, accountType } = require('./account')

function frames (message) {
  const hex = bytes => Buffer.from(bytes).toString('hex')
  if (message.getEntryList) return message.getEntryList().map(frames)
  if (message.getKeyList_asU8) return message.getKeyList_asU8().map(hex)
  const result = {}
  if (message.getKey_asU8) result.key = hex(message.getKey_asU8())
  if (message.getValue_asU8) result.value = hex(message.getValue_asU8())
  if (message.getPresent) result.present = message.getPresent()
  return result
}

async function run (host, port, cacheName, operation) {
  assert.ok(host && /^\d+$/.test(port) && /^(pof|java)-.+/.test(cacheName),
    'Expected HOST PORT pof-...|java-... OP')
  const report = { cache: cacheName, operation, protocol: 'v0', responses: [] }
  const capture = (options, nextCall) => new InterceptingCall(nextCall(options), {
    start (metadata, listener, next) {
      next(metadata, {
        onReceiveMessage (message, forward) {
          if (message) report.responses.push(frames(message))
          forward(message)
        }
      })
    },
    sendMessage (message, next) {
      report.method = options.method_definition.path
      report.format = message.getFormat()
      report.request = frames(message)
      next(message)
    }
  })
  const session = new Session({
    address: host + ':' + port, tls: { enabled: false }, format: 'pof', pofTypes: [accountType],
    readyTimeoutInMillis: 10000, callOptions: () => ({ deadline: Date.now() + 15000, interceptors: [capture] })
  })
  const cache = session.getCache(cacheName)
  const first = new Account('Ada', 42n, 'EUR')
  const second = new Account('Ada', 43n, 'EUR')
  try {
    switch (operation) {
      case 'put':
        assert.equal(await cache.set('a', first), null)
        break
      case 'overwrite':
        assert.deepEqual(await cache.set('a', second), first)
        break
      case 'get':
        assert.deepEqual(await cache.get('a'), second)
        break
      case 'putall':
        await cache.setAll(new Map([['a', first], ['b', second]]))
        break
      case 'getall': {
        const result = await cache.getAll(['a', 'b'])
        assert.equal(result.size, 2)
        assert.deepEqual(result.get('a'), first)
        assert.deepEqual(result.get('b'), second)
        break
      }
      default: throw new Error('Expected put, overwrite, get, putall or getall')
    }
    assert.equal(report.format, 'pof')
    assert.equal(report.responses.length, operation === 'getall' ? 2 : 1)
    report.passed = true
  } finally {
    console.log(JSON.stringify(report))
    await session.close()
  }
}

if (require.main === module) {
  run(...process.argv.slice(2)).catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
