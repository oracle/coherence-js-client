/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { EventEmitter } from 'node:events'

type Reset = { owners: Set<() => void>, disconnect: () => void, deferred?: Array<() => void> }
const sessions = new WeakMap<EventEmitter, Reset>()

/** @internal One synchronous withdrawal phase precedes every public callback.
 * A stream-only gap can use the same phase without resetting sibling streams. */
export function withdraw (session: EventEmitter, change: () => void): void {
  const state = sessions.get(session)
  if (!state || state.deferred) return change()
  const callbacks: Array<() => void> = []
  state.deferred = callbacks
  try { change() } finally { state.deferred = undefined }
  for (const callback of callbacks) callback()
}

export function afterWithdrawal (session: EventEmitter, notify: () => void): void {
  const deferred = sessions.get(session)?.deferred
  if (deferred) deferred.push(notify)
  else notify()
}

export function onConnectionLoss (session: EventEmitter, reset: () => void): () => void {
  let state = sessions.get(session)
  if (!state) {
    const owners = new Set<() => void>()
    const disconnect = () => withdraw(session, () => {
      for (const owner of Array.from(owners)) if (owners.has(owner)) owner()
    })
    state = { owners, disconnect }
    sessions.set(session, state)
    // User session listeners may have been registered before any cache.
    session.prependListener('session_disconnected', disconnect)
  }
  state.owners.add(reset)
  return () => {
    state.owners.delete(reset)
    if (!state.owners.size) {
      session.off('session_disconnected', state.disconnect)
      sessions.delete(session)
    }
  }
}
