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
const { Session, PofFrame } = require('../../lib')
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

// Account frames from Java S2. The encoded client has no Account binding.
const framesByBalance = {
  42: '15929c0102004e0341646101422a024e0345555240',
  43: '15929c0102004e0341646101422b024e0345555240'
}

function account (mode, balance) {
  if (mode === 'json') {
    return { '@class': 'account', owner: 'Ada', balance, currency: 'EUR' }
  }
  if (mode === 'encoded') return new PofFrame(Buffer.from(framesByBalance[balance], 'hex'))
  return new Account('Ada', BigInt(balance), 'EUR')
}

function check (mode, value, balance) {
  if (mode === 'encoded') {
    assert.equal(value.toBuffer().toString('hex'), framesByBalance[balance])
  } else if (mode === 'json') {
    assert.deepEqual([value.owner, value.balance, value.currency], ['Ada', balance, 'EUR'])
  } else {
    assert.deepEqual(value, account(mode, balance))
  }
}

async function run (host, port, cacheName, operation, mode = 'typed') {
  assert.ok(['typed', 'encoded', 'json'].includes(mode))
  const format = mode === 'json' ? 'json' : 'pof'
  assert.ok(host && /^\d+$/.test(port) && /^(pof|java)-.+/.test(cacheName),
    'Expected HOST PORT pof-...|java-... OP')
  const report = { mode, cache: cacheName, operation, protocol: 'v0', responses: [] }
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
    address: host + ':' + port, tls: { enabled: false }, format, pofTypes: mode === 'typed' ? [accountType] : [],
    readyTimeoutInMillis: 10000, callOptions: () => ({ deadline: Date.now() + 15000, interceptors: [capture] })
  })
  const typed = session.getCache(cacheName)
  const cache = mode === 'encoded' ? typed.encoded() : typed
  const first = account(mode, 42)
  const second = account(mode, 43)
  try {
    switch (operation) {
      case 'put':
        assert.equal(await cache.set('a', first), null)
        break
      case 'overwrite':
        check(mode, await cache.set('a', second), 42)
        break
      case 'get':
        check(mode, await cache.get('a'), 43)
        break
      case 'putall':
        await cache.setAll(new Map([['a', first], ['b', second]]))
        break
      case 'getall': {
        const result = await cache.getAll(['a', 'b'])
        assert.equal(result.size, 2)
        check(mode, result.get('a'), 42)
        check(mode, result.get('b'), 43)
        break
      }
      default: throw new Error('Expected put, overwrite, get, putall or getall')
    }
    assert.equal(report.format, format)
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
