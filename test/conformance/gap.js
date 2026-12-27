/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { once } = require('node:events')
const { event } = require('../../lib')

// Test-only transport control. Stop the real v0 stream and hold connection
// readiness for its replacement. Use an independent session for peer writes.
async function interrupt (cache, listener) {
  const manager = cache.mapEventsHandler
  const stream = await manager.ensureStream()
  const wait = cache.client.waitForReady
  const gate = Promise.withResolvers()
  cache.client.waitForReady = (...args) => gate.promise.then(() => wait.apply(cache.client, args))
  const release = () => {
    cache.client.waitForReady = wait
    gate.resolve()
  }
  const signal = AbortSignal.timeout(10000)
  try {
    const reset = once(listener, event.ListenerLifecycleEvent.RESET, { signal })
    stream.cancel()
    await reset
  } catch (error) {
    release()
    throw error
  }
  return async () => {
    const ready = once(listener, event.ListenerLifecycleEvent.READY, { signal: AbortSignal.timeout(10000) })
    release()
    await ready
    if (await manager.ensureStream() === stream) throw new Error('Retired stream was reused')
  }
}

module.exports = { interrupt }
