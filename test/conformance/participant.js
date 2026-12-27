/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { Session } = require('../../lib')
const { PofSerializer } = require('../../lib/pof')
const { AccountV1, v1, v2 } = require('../pof/portable')
const { fresh } = require('../view/scenarios')
const { Subscription } = require('./subscription')
const { balance, decode, entries, fault, predicate, presence, requireArg, text } = require('./values')

// One dedicated connection per role. Only a schema edit uses a second
// session so the reader never sees properties defined after version 1.
class Participant {
  constructor ({ address, format, cache }, timeout) {
    this.format = format
    this.name = cache
    this.options = { address, format, tls: { enabled: false },
      requestTimeoutInMillis: timeout, readyTimeoutInMillis: timeout }
    this.session = new Session({ ...this.options, pofTypes: format === 'pof' ? [v2] : [] })
    this.cache = this.session.getCache(cache)
  }

  async edit (key, { typeId, readerVersion, patch }) {
    if (this.format !== 'pof' || typeId !== 10002 || readerVersion !== 1) {
      throw fault('UNSUPPORTED', 'Expected POF Account with readerVersion 1')
    }
    const amount = balance(patch?.balance)
    requireArg(Object.keys(patch).length === 1, 'Only balance edits are supported')
    this.editor ??= new Session({ ...this.options, pofTypes: [v1] })
    const cache = this.editor.getCache(this.name)
    const account = await cache.get(key)
    requireArg(account instanceof AccountV1, 'Expected a stored Account')
    account.balance = amount
    // Preserve the opaque remainder attached to this instance. Inspect the
    // outgoing root for the retained data version without using the v2 schema.
    const frame = cache.getSerializer().serialize(account)
    const dataVersion = new PofSerializer().deserialize(frame).version
    await cache.set(key, account)
    return { value: { typeId, version: readerVersion,
      fields: { owner: account.owner, balance: account.balance.toString() } }, dataVersion }
  }

  async lookup (source, key) {
    const missing = Symbol('absent')
    const value = await source.getOrDefault(key, missing)
    return presence(this.format, value !== missing, value)
  }

  async mutate (op, key, args) {
    const value = op === 'put' ? decode(this.format, args.value) : undefined
    // An additional RPC is only meaningful if the runner explicitly
    // guarantees no competing writers or expiry between the two calls.
    const { preflightPresence = false } = args
    requireArg(typeof preflightPresence === 'boolean', 'Expected boolean preflightPresence')
    const had = preflightPresence && await this.cache.has(key)
    const old = op === 'put' ? await this.cache.set(key, value) : await this.cache.delete(key)
    if (preflightPresence) {
      return { previous: presence(this.format, had, old), presenceSource: 'preflight-serialized' }
    }
    const previous = old == null ? { present: null, value: null } : presence(this.format, true, old)
    return { previous, presenceSource: 'unavailable' }
  }

  async subscribe (args) {
    requireArg(!this.sub, 'Only one subscription is supported per process')
    const sub = new Subscription(this.cache, this.format, args)
    try {
      const result = await sub.open()
      this.sub = sub
      return result
    } catch (error) {
      await sub.close()
      throw error
    }
  }

  async execute (op, args) {
    if (this.sub?.current.failure && !['close', 'unsubscribe', 'events'].includes(op)) throw this.sub.current.failure
    if (this.sub?.resume && !['resume', 'events', 'close'].includes(op)) {
      throw fault('INTERRUPTED', 'Stream interrupted')
    }
    switch (op) {
      case 'get': return this.lookup(this.cache, text(args.key, 'key'))
      case 'remove':
      case 'put': return this.mutate(op, text(args.key, 'key'), args)
      case 'editAccountV1': return this.edit(text(args.key, 'key'), args)
      case 'query': return { entries: entries(this.format, await fresh(this.cache, predicate(this.format, args.predicate))) }
      case 'subscribe': return this.subscribe(args)
      case 'close':
        await this.close()
        return { closed: true }
      default: return this.subscriptionOp(op, args)
    }
  }

  async subscriptionOp (op, args) {
    if (['events', 'snapshot', 'interrupt', 'resume', 'unsubscribe'].includes(op)) {
      requireArg(this.sub && args.subscriptionId === this.sub.id, 'Unknown subscription')
    }
    switch (op) {
      case 'nearGet':
        requireArg(this.sub, 'Subscribe before using nearGet')
        return this.lookup(this.sub.near, text(args.key, 'key'))
      case 'snapshot':
        requireArg(this.sub?.view, 'Subscribe with view enabled before taking snapshots')
        return this.sub.snapshot(args)
      case 'events': return this.sub.events(args)
      case 'interrupt': return this.sub.pause()
      case 'resume': return this.sub.restore()
      case 'unsubscribe': {
        const result = await this.sub.close()
        this.sub = undefined
        return result
      }
      default: throw fault('UNSUPPORTED', 'Unknown operation')
    }
  }

  async close () {
    try {
      if (!this.sub?.resume) await this.sub?.close()
    } finally {
      await Promise.all([this.session.close(), this.editor?.close()])
    }
    const manager = this.cache.mapEventsHandler
    if (manager.groups.size || manager.routes.size) throw new Error('Listener state leaked')
  }
}

module.exports = { Participant }
