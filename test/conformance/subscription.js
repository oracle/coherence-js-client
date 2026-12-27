/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { event, Filters } = require('../../lib')
const { isDeepStrictEqual } = require('node:util')
const { once, EventEmitter } = require('node:events')
const { ViewInvalidation } = require('../../lib/view-generation')
const { interrupt } = require('./gap')
const { entries, fault, predicate, presence, requireArg, text } = require('./values')

// Preserve pre-ACK deliveries, and retain old generations across reconnect.
// A coordinator can retry a cursor but must detect evidence it has outlived.
class Evidence extends EventEmitter {
  constructor (subscriptionId, generation) {
    super()
    this.subscriptionId = subscriptionId
    this.generation = generation
    this.records = []
    this.lastSequence = 0
  }

  capture (format, filter, type, change) {
    try {
      const { id, mask, lite } = filter
      const record = { subscriptionId: this.subscriptionId, generation: this.generation,
        sequence: ++this.lastSequence, filterId: id, mask, lite, type, key: change.key }
      if (!lite) {
        record.old = presence(format, type !== 'insert', change.oldValue)
        record.new = presence(format, type !== 'delete', change.newValue)
      }
      if (this.records.length >= 1024) this.records.shift()
      this.records.push(record)
    } catch (error) {
      this.failure = error
    }
    this.emit('available')
  }

  async read ({ afterSequence, waitMs = 0 }) {
    requireArg(Number.isSafeInteger(afterSequence) && afterSequence >= 0 && afterSequence <= this.lastSequence,
      'Invalid event cursor')
    requireArg(Number.isInteger(waitMs) && waitMs >= 0 && waitMs <= 120000, 'Invalid waitMs')
    if (!this.failure && waitMs && this.lastSequence === afterSequence) {
      try {
        await once(this, 'available', { signal: AbortSignal.timeout(waitMs) })
      } catch (error) {
        if (error.name !== 'AbortError') throw error
      }
    }
    if (this.failure) throw this.failure
    if (afterSequence < this.lastSequence - this.records.length) throw fault('CURSOR_EXPIRED', 'Expired event cursor')
    return { events: this.records.filter(row => row.sequence > afterSequence), nextSequence: this.lastSequence }
  }
}

class Subscription {
  routes = []
  history = new Map()

  constructor (cache, format, { subscriptionId, filters, view = false }) {
    this.cache = cache
    this.format = format
    this.id = text(subscriptionId, 'subscriptionId')
    requireArg(Array.isArray(filters) && filters.length && filters.length <= 16, 'Expected 1-16 filters')
    requireArg(typeof view === 'boolean', 'Expected boolean view')
    this.openView = view
    this.filters = filters
    this.filter = predicate(format, filters[0]?.predicate)
    this.nextGeneration()
  }

  nextGeneration () {
    const generation = (this.current?.generation ?? 0) + 1
    this.current = new Evidence(this.id, generation)
    if (this.history.size >= 8) this.history.delete(this.history.keys().next().value)
    this.history.set(generation, this.current)
  }

  async open () {
    const ids = new Set()
    for (const filter of this.filters) {
      requireArg(filter && typeof filter === 'object', 'Expected event filter')
      const { id, mask, lite } = filter
      requireArg((Number.isSafeInteger(id) || (typeof id === 'string' && id.length)) && !ids.has(id), 'Expected distinct filter IDs')
      requireArg(Number.isInteger(mask) && mask > 0 && mask <= 63 && typeof lite === 'boolean', 'Invalid event filter')
      if (!isDeepStrictEqual(filter.predicate, this.filters[0].predicate)) {
        throw fault('UNSUPPORTED', 'One view predicate per subscriber')
      }
      ids.add(id)
      const listener = new event.MapListener()
      const selector = Filters.event(this.filter, mask)
      for (const type of Object.values(event.MapEventType)) {
        listener.on(type, change => this.current.capture(this.format, filter, type, change))
      }
      await this.cache.addMapListener(listener, selector, lite)
      this.routes.push({ listener, selector })
    }
    this.near = await this.cache.near({ maxEntries: 256, maxBytes: 65536 })
    if (this.openView) this.view = await this.cache.view(this.filter)
    // An unplanned gap cannot be spliced into the coordinator's current
    // generation. Wake a pending drain and require a new subscription.
    this.routes[0].listener.on(event.ListenerLifecycleEvent.RESET, () => {
      if (this.interrupting) return
      this.current.failure = fault('INTERRUPTED', 'Unexpected listener reset')
      this.current.emit('available')
    })
    return { acknowledged: true, generation: this.current.generation, subscriptions: [this.id], viewReady: !!this.view?.ready }
  }

  events (args) {
    const evidence = this.history.get(args.generation)
    requireArg(Number.isSafeInteger(args.generation) && args.generation >= 1 &&
      args.generation <= this.current.generation, 'Invalid generation')
    if (!evidence) throw fault('CURSOR_EXPIRED', 'Expired event generation')
    return evidence.read(args)
  }

  async snapshot (args = {}) {
    if (args.predicate && !isDeepStrictEqual(args.predicate, this.filters[0].predicate)) {
      throw fault('UNSUPPORTED', 'Snapshot predicate differs from subscription')
    }
    if (!this.view.ready) throw fault('INTERRUPTED', 'View is unavailable')
    try {
      const rows = new Map(await Array.fromAsync(this.view))
      return { generation: this.current.generation, state: 'ready', entries: entries(this.format, rows) }
    } catch (error) {
      if (error instanceof ViewInvalidation) throw fault('INTERRUPTED', error.message)
      throw error
    }
  }

  async pause () {
    this.previousResyncs = this.view?.metrics.resyncCount
    this.interrupting = true
    try {
      this.resume = await interrupt(this.cache, this.routes[0].listener)
    } finally {
      this.interrupting = false
    }
    if (this.view?.ready || this.near.stats.residentEntries) throw new Error('Local state survived reset')
    return { generation: this.current.generation, state: 'interrupted', reconnectHeld: true }
  }

  async restore () {
    requireArg(this.resume, 'No interrupted subscription')
    this.nextGeneration()
    await this.resume()
    this.resume = undefined
    await this.view?.whenReady()
    if (this.current.failure) throw this.current.failure
    if (this.view && this.view.metrics.resyncCount <= this.previousResyncs) {
      throw fault('INTERRUPTED', 'Resume did not replace the view')
    }
    return { generation: this.current.generation, state: 'ready', subscriptions: [this.id], viewReady: !!this.view?.ready }
  }

  async close () {
    await this.view?.close()
    await this.near?.close()
    for (const { listener, selector } of this.routes) {
      await this.cache.removeMapListener(listener, selector)
      listener.removeAllListeners()
    }
    this.routes.length = 0
    return { subscriptionId: this.id, acknowledged: true }
  }
}

module.exports = { Subscription, Evidence }
