/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */


const assert = require('node:assert/strict')
const { Readable } = require('node:stream')
const { setImmediate: tick } = require('node:timers/promises')
const { describe, it } = require('mocha')
const { BytesValue } = require('google-protobuf/google/protobuf/wrappers_pb')
const { util } = require('../lib')
const { NamedCacheClient } = require('../lib/named-cache-client')
const { EntryResult } = require('../lib/grpc/messages_pb')
const { PofContext } = require('../lib/pof-context')

const more = Buffer.of(0, 255, 66)

function stub (method, serializer = new util.JSONSerializer()) {
  const calls = []
  const ready = []
  const open = (request, options) => {
    const call = new Readable({ objectMode: true, highWaterMark: 2, read () {} })
    call.cookie = Buffer.from(request.getCookie_asU8())
    call.options = options
    call.cancelled = 0
    call.cancel = () => {
      ++call.cancelled
      setImmediate(() => call.emit('error', new Error('late cancellation')))
    }
    calls.push(call)
    return call
  }
  const keys = method === 'keys'
  const cache = Object.assign(Object.create(NamedCacheClient.prototype), {
    serializer,
    session: { options: { readyTimeoutInMillis: 30000 }, callOptions: () => ({}) },
    requestFactory: new util.RequestFactory('scores', 'scope', serializer),
    client: {
      waitForReady: (until, done) => { ready.push(until); done() },
      [keys ? 'nextKeySetPage' : 'nextEntrySetPage']: open
    }
  })
  const header = (cookie = Buffer.alloc(0)) => keys
    ? new BytesValue().setValue(cookie) : new EntryResult().setCookie(cookie)
  const row = (key, value) => keys ? new BytesValue().setValue(serializer.serialize(key))
    : new EntryResult().setKey(serializer.serialize(key)).setValue(serializer.serialize(value))
  return { cache, ready, calls, header, row }
}

async function drain (rows, method) {
  const all = []
  for await (const value of rows) all.push(method === 'entries' ? [value.key, value.value] : value)
  return all
}

describe('Closing paged queries', () => {
  for (const method of ['keys', 'entries', 'values']) {
    for (const serializer of [new util.JSONSerializer(), new PofContext()]) {
      it(method + ' advances empty pages on demand with one deadline in ' + serializer.format, async () => {
        const { cache, calls, ready, header, row } = stub(method, serializer)
        const deadline = new Date(Date.now() + 10000)
        let options = 0
        cache.session.callOptions = () => { options++; return { deadline } }
        const rows = (await cache[method]()).iterator()
        assert.equal(calls.length, 0)
        const first = rows.next()
        await tick()
        calls[0].push(header(more))
        calls[0].push(null)
        await tick()
        assert.deepEqual(calls[0].cookie, Buffer.alloc(0))
        assert.deepEqual(calls[1].cookie, more)
        calls[1].push(header(Buffer.of(42)))
        calls[1].push(row('a', null))
        assert.equal((await first).done, false)
        calls[1].push(null)
        await tick()
        assert.equal(calls.length, 2)
        const rest = drain(rows, method)
        await tick()
        assert.deepEqual(calls[2].cookie, Buffer.of(42))
        calls[2].push(header())
        const items = [['b', 0], ['c', 0], ['d', null], ['e', null]]
        for (const pair of items) calls[2].push(row(...pair))
        calls[2].push(null)
        assert.deepEqual(await rest, method === 'entries' ? items : items.map(e => e[method === 'keys' ? 0 : 1]))
        assert.deepEqual(ready, Array(3).fill(+deadline))
        assert.equal(options, 1)
        assert.ok(calls.every(c => c.options.deadline === deadline && !c.cancelled))
        assert.equal((await rows.next()).done, true)
      })
    }

    it(method + ' delivers buffered rows before a terminal error once and retires the cookie', async () => {
      const { cache, calls, header, row } = stub(method)
      const rows = (await cache[method]())[Symbol.asyncIterator]()
      const first = rows.next()
      await tick()
      const [call] = calls
      call.push(header(more))
      call.push(row('a', 1))
      assert.equal((await first).done, false)
      const failure = new Error('partial query')
      call.push(row('b', 2))
      call.push(null)
      call.emit('error', failure)
      const second = await rows.next()
      assert.equal(second.done, false)
      assert.equal(method === 'entries' ? second.value.key : second.value, method === 'values' ? 2 : 'b')
      await assert.rejects(rows.next(), err => err === failure)
      assert.equal((await rows.next()).done, true)
      assert.equal(calls.length, 1)
      assert.equal(call.cancelled, 0)
    })

    it(method + ' closes a pending read and leaves another iterator on the same set usable', async () => {
      const { cache, calls, header, row } = stub(method)
      const set = await cache[method]()
      const unused = set.iterator()
      await unused.close()
      assert.equal((await unused.next()).done, true)
      assert.equal(calls.length, 0)
      const rows = set.iterator()
      const sibling = set.iterator()
      const next = rows.next()
      const queued = rows.next()
      const other = sibling.next()
      await tick()
      calls[0].push(header(more))
      await tick()
      await Promise.all([rows.close(), rows.return(), rows.close()])
      assert.equal((await next).done, true)
      assert.equal((await queued).done, true)
      assert.equal(calls[0].cancelled, 1)
      calls[0].emit('data', row('late', 'late'))
      calls[0].emit('end')
      calls[1].push(header())
      calls[1].push(row('ok', 42))
      calls[1].push(null)
      assert.equal((await other).done, false)
      assert.equal((await sibling.next()).done, true)
      assert.equal(calls[1].cancelled, 0)
      assert.equal(calls.length, 2)
    })

    it(method + ' stops on break or signal before continuing a page', async () => {
      for (const abort of [true, false]) {
        const { cache, calls, header, row } = stub(method)
        const controller = new AbortController()
        const reason = new Error('stop')
        const rows = (await cache[method]()).iterator({ signal: controller.signal })
        const first = rows.next()
        await tick()
        const [call] = calls
        call.push(header(more))
        call.push(row('a', 0))
        call.push(row('b', false))
        call.push(row('c', null))
        assert.equal((await first).done, false)
        if (abort) {
          controller.abort(reason)
          await assert.rejects(rows.next(), err => err === reason)
        } else {
          for await (const item of rows) { assert.notEqual(item, null); break }
        }
        await tick()
        assert.equal(call.cancelled, 1)
        assert.equal(call.readableLength, 0)
        assert.equal((await rows.next()).done, true)
        assert.equal(calls.length, 1)
      }
    })

    it(method + ' rejects a missing continuation header and never reuses the old cookie', async () => {
      const { cache, calls, header } = stub(method)
      const rows = (await cache[method]()).iterator()
      const next = rows.next()
      await tick()
      calls[0].push(header(more))
      calls[0].push(null)
      await tick()
      calls[1].push(null)
      await assert.rejects(next, /Missing query page header/)
      assert.equal((await rows.next()).done, true)
      assert.equal(calls.length, 2)
    })
  }

  it('does not dispatch after close or abort during continuation readiness', async () => {
    for (const abort of [false, true]) {
      const { cache, calls, header } = stub('keys')
      const controller = new AbortController()
      const rows = (await cache.keys()).iterator({ signal: controller.signal })
      const next = rows.next()
      await tick()
      let ready
      cache.client.waitForReady = (_, done) => { ready = done }
      calls[0].push(header(more))
      calls[0].push(null)
      await tick()
      if (abort) {
        controller.abort()
        await assert.rejects(next, { name: 'AbortError' })
      } else {
        await rows.return()
        assert.equal((await next).done, true)
      }
      ready()
      await tick()
      assert.equal(calls.length, 1)
    }
  })

  it('aborts a blocked read, drops late replies and does not fetch a continuation', async () => {
    const { cache, calls, header, row } = stub('entries')
    const controller = new AbortController()
    const rows = (await cache.entries()).iterator({ signal: controller.signal })
    const first = rows.next()
    await tick()
    calls[0].push(header(more))
    await tick()
    controller.abort()
    await assert.rejects(first, { name: 'AbortError' })
    calls[0].emit('data', row('late', 0))
    calls[0].emit('end')
    assert.equal((await rows.next()).done, true)
    assert.equal(calls[0].cancelled, 1)
    assert.equal(calls.length, 1)
  })

  it('does not start a page after its original deadline has passed', async () => {
    const { cache, calls } = stub('keys')
    cache.session.callOptions = () => ({ deadline: Date.now() - 1 })
    await assert.rejects((await cache.keys()).iterator().next(), /deadline/)
    assert.equal(calls.length, 0)
  })

  it('discards a malformed entry page before any continuation', async () => {
    const { cache, calls, row } = stub('entries')
    const rows = (await cache.entries()).iterator()
    const next = rows.next()
    await tick()
    calls[0].push(row('not a cookie', 3))
    await assert.rejects(next, /Missing entry page header/)
    assert.equal(calls[0].cancelled, 1)
    assert.equal((await rows.next()).done, true)
  })
})
