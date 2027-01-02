/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { event, InvalidationListener, notify } from '../../events'
import { EventProjection } from '../../event-projection'
import type { extractor } from '../../extractors'
import { filter, Filters } from '../../filters'
import type { NamedCache } from '../../named-cache-client'
import type { PofContext } from '../../pof-context'
import type { PofValue } from '../../pof'
import type { CacheChannel, Command, Prime, Send } from './connection'
import type { Key } from './keys'
import { inline } from './operations'
import { binary, request, requireWire, versions, yes, type Change, type Fields } from './protocol'

type Listener<K, V> = event.MapListener<K, V>
type Selector<K> = K | filter.Filter | null
type Target = { name: string, value: PofValue, key?: Buffer, projected: boolean }
type Owner = { lite: boolean, priming: boolean }
interface Group<K, V> {
  target: Target
  owners: Map<Listener<K, V>, Owner>
  id: bigint
  lite: boolean
}

const { RESET, READY } = event.ListenerLifecycleEvent
const types = [undefined, event.MapEventType.INSERT, event.MapEventType.UPDATE, event.MapEventType.DELETE]

function keyTarget (key: Key): Target {
  return { name: 'k:' + key.frame.toString('base64'), value: binary(key.routed), key: key.frame, projected: false }
}

function registration (target: Target, id: bigint, add: boolean, lite: boolean, ack?: () => void, prime = false): Command<void> {
  const fields: Fields = [[1, target.value]]
  const offset = target.key ? 2 : 3
  if (!target.key) fields.push([2, { type: 'Long', value: id }])
  if (add) fields.push([offset, yes])
  if (lite) fields.push([offset + 1, yes])
  if (prime) fields.push([5, yes])
  return (channel, seq, version = versions.namedCache) => request(channel, version, target.key ? 11 : 12, seq, fields,
    result => {
      requireWire(result.type === 'null')
      ack?.()
    })
}

/** One registry per cache channel. Changes, restore and foreground operations
 * share the session's admission gate. Owners outlive a socket, routes do not. */
export class Listeners<K, V> {
  private readonly groups = new Map<string, Group<K, V>>()
  private readonly routes = new Map<bigint | string, Group<K, V>>()
  private readonly internal = new WeakSet<Listener<K, V>>()
  private next = BigInt(0)
  private generation = 1
  private retry?: NodeJS.Timeout
  private backoff = 100
  private closed = false
  private restoring = false
  private tail = Promise.resolve()
  private pending = 0
  private bytes = 0
  private queued = 0

  constructor (private readonly channel: CacheChannel, private readonly codec: PofContext,
               private readonly source: () => NamedCache<K, V>) {
    channel.entry = change => this.dispatch(change)
  }

  private target (selector?: Selector<K>): Target {
    if (selector != null && !(selector instanceof filter.Filter)) return keyTarget(this.channel.keys.freeze(selector))
    const selected = selector instanceof filter.Filter ? selector : Filters.always()
    const predicate = selected instanceof filter.MapEventFilter || selected instanceof EventProjection
      ? selected : Filters.event(selected, filter.MapEventFilter.ALL)
    const bytes = this.codec.serializeControl('event', predicate)
    const value = inline(bytes)
    return { name: 'f:' + bytes.toString('base64'), value, projected: value.type === 'UserType' && value.typeId === 88 }
  }

  async change (listener: Listener<K, V>, selector?: Selector<K>, lite?: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted()
    this.channel.check()
    if (!(listener instanceof event.MapListener)) throw new TypeError('Expected a MapListener')
    if (lite !== undefined && typeof lite !== 'boolean') throw new TypeError('Expected a boolean lite flag')
    const target = this.target(selector)
    if (listener.priming && !target.key) throw new TypeError('Priming requires a single key')
    return this.queue(listener, target, lite, signal)
  }

  async project<R> (predicate: filter.Filter | null, property: extractor.ValueExtractor,
                     callback: (change: event.ProjectedEvent<K, R>) => void, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (typeof callback !== 'function') throw new TypeError('Expected a projection callback')
    const target = this.target(new EventProjection(predicate, property))
    const listener = new event.MapListener<K, V>()
    for (const type of Object.values(event.MapEventType)) {
      listener.on(type, (change: event.MapEvent<K, R>) => callback({
        name: change.name, type, synthetic: change.synthetic, priming: change.priming, expired: change.expired,
        get key () { return change.key },
        get oldValue () { return change.oldValue ?? null },
        get newValue () { return change.newValue ?? null }
      }))
    }
    await this.queue(listener, target, false, signal)
    return { close: async (signal?: AbortSignal) => {
      if (!this.closed) await this.queue(listener, target, undefined, signal)
    } }
  }

  // Serialize bulk present-key registrations without filling the session's
  // foreground queue. Each deadline includes time waiting behind earlier ACKs.
  private async queue (listener: Listener<K, V>, target: Target, lite?: boolean, signal?: AbortSignal) {
    if (this.pending >= 4096) throw new RangeError('Extend listener queue full')
    const timeout = AbortSignal.timeout(this.channel.timeout)
    const limit = signal ? AbortSignal.any([signal, timeout]) : timeout
    limit.throwIfAborted()
    const generation = this.generation
    const disposable = this.internal.has(listener)
    this.pending++
    const op = this.tail.then(async () => {
      limit.throwIfAborted()
      if (lite !== undefined && generation !== this.generation) throw new Error('Extend listener generation lost')
      if (lite === undefined && this.discardOffline(listener, target)) return
      // A retiring view or front may abort while its ACK is already in
      // flight. Finish that exchange and remove just its membership, without
      // interrupting other consumers of the session.
      return this.channel.execute(async (send, _, prime) => {
        limit.throwIfAborted()
        await this.update(listener, target, lite, send, prime)
        if (disposable && limit.aborted && lite !== undefined) {
          await this.update(listener, target, undefined, send, prime)
        }
      }, disposable ? timeout : limit)
    })
    this.tail = op.then(() => {}, () => {}).finally(() => { this.pending-- })
    const done = Promise.withResolvers<void>()
    const abort = () => done.reject(limit.reason)
    limit.addEventListener('abort', abort, { once: true })
    op.then(done.resolve, done.reject)
    try { await done.promise } finally { limit.removeEventListener('abort', abort) }
  }

  private discardOffline (listener: Listener<K, V>, target: Target) {
    const group = this.groups.get(target.name)
    if (!group?.owners.has(listener)) return true
    if (!this.channel.restore || this.restoring) return false
    group.owners.delete(listener)
    if (!group.owners.size) this.groups.delete(target.name)
    return true
  }

  private route (group: Group<K, V>) {
    return group.target.key ? group.target.name : group.id
  }

  // Install the route while parsing the ACK. The very next message can be
  // an entry in the same buffer, before the awaiting promise resumes.
  private install (group: Group<K, V>, send: Send) {
    return send(registration(group.target, group.id, true, group.lite,
      () => this.routes.set(this.route(group), group)))
  }

  private async unsubscribe (listener: Listener<K, V>, group: Group<K, V>, send: Send) {
    if (group.owners.size === 1) {
      await send(registration(group.target, group.id, false, group.lite,
        () => this.routes.delete(this.route(group))))
      this.groups.delete(group.target.name)
    }
    group.owners.delete(listener)
  }

  private async update (listener: Listener<K, V>, target: Target, lite: boolean | undefined, send: Send, prime: Prime) {
    const group = this.groups.get(target.name)
    const owner = group?.owners.get(listener)
    if (owner?.lite === lite) return
    if (lite === undefined) {
      if (group) await this.unsubscribe(listener, group, send)
      return
    }
    // Java upgrades a lite route in place. Keep the heavier route until its
    // last owner leaves, avoiding a remove/add blind interval for readers.
    const next: Group<K, V> = {
      target: group?.target ?? target, owners: new Map(group?.owners),
      id: group?.id ?? (target.key ? BigInt(0) : ++this.next), lite: lite && (group?.lite ?? true)
    }
    const refresh = !owner && listener.priming
    const member = { lite, priming: listener.priming }
    if (!refresh) next.owners.set(listener, member)
    if (group?.lite !== next.lite) await this.install(next, send)
    if (refresh) {
      try {
        const initial = await prime(registration(next.target, next.id, true, false, undefined, true), next.target.key!)
        next.owners.set(listener, member)
        this.deliver(initial, [next], listener)
      } catch (error) {
        // An ordinary subscription may already exist without a committed owner.
        this.channel.fail(error)
        throw error
      }
    }
    this.channel.check()
    this.groups.set(target.name, next)
    this.routes.set(this.route(next), next)
  }

  private dispatch (change: Change) {
    if (change.priming) throw new Error('Unexpected priming event on ordinary Extend channel')
    const groups = new Set<Group<K, V>>()
    if (!change.transformed) {
      const key = this.routes.get('k:' + Buffer.from(change.key).toString('base64'))
      if (key) groups.add(key)
    }
    for (const id of change.filters) {
      const group = this.routes.get(id)
      if (group?.target.projected === change.transformed) groups.add(group)
    }
    this.deliver(change, groups)
  }

  private deliver (change: Change, groups: Iterable<Group<K, V>>, only?: Listener<K, V>) {
    const recipients = new Map<Listener<K, V>, Array<() => boolean>>()
    for (const group of groups) {
      for (const [listener, owner] of group.owners) {
        if ((only && listener !== only) || (change.priming && !owner.priming)) continue
        const active = recipients.get(listener) ?? []
        active.push(() => this.groups.get(group.target.name)?.owners.get(listener) === owner)
        recipients.set(listener, active)
      }
    }
    const emit = (listener: Listener<K, V>) =>
      notify(listener, types[change.id]!, new event.MapEvent(this.source(), change, this.codec))
    for (const listener of recipients.keys()) {
      if (listener instanceof InvalidationListener || this.internal.has(listener)) {
        emit(listener)
        recipients.delete(listener)
      }
    }
    if (!recipients.size) return
    // Never run application callbacks inside the TCP reader. Keep the backlog
    // bounded and treat overflow as a gap, not a silently dropped event.
    const size = change.key.length + (change.oldValue?.length ?? 0) + (change.newValue?.length ?? 0) +
      change.filters.length * 8
    if (this.queued >= 4096 || this.bytes + size > 32 * 1024 * 1024) throw new RangeError('Extend event backlog exceeded')
    const generation = this.generation
    this.queued++
    this.bytes += size
    setImmediate(() => {
      this.queued--
      this.bytes -= size
      for (const [listener, active] of recipients) {
        if (!this.closed && generation === this.generation && active.some(check => check())) emit(listener)
      }
    })
  }

  private announce (type: event.ListenerLifecycleEvent, deferred?: Array<() => void>) {
    const all = new Set<Listener<K, V>>()
    for (const group of this.groups.values()) for (const listener of group.owners.keys()) all.add(listener)
    for (const listener of all) {
      if (listener instanceof InvalidationListener || this.internal.has(listener)) {
        notify(listener, type, this.generation)
        all.delete(listener)
      }
    }
    const deliver = () => {
      for (const listener of all) {
        if (this.closed) return
        notify(listener, type, this.generation)
      }
    }
    if (deferred) deferred.push(deliver)
    else deliver()
  }

  gap (deferred: Array<() => void>) {
    this.generation++
    this.routes.clear()
    this.channel.restore = this.restore
    this.announce(RESET, deferred)
    this.schedule()
  }

  private schedule () {
    if (this.closed || !this.groups.size || !this.channel.restore || this.retry) return
    this.retry = setTimeout(() => {
      this.retry = undefined
      if (this.groups.size && this.channel.restore) {
        void this.channel.execute(() => Promise.resolve()).catch(() => this.schedule())
      }
    }, this.backoff)
    this.retry.unref()
    this.backoff = Math.min(this.backoff * 2, 5000)
  }

  private readonly restore = async (send: Send, prime: Prime) => {
    this.restoring = true
    try {
      for (const group of this.groups.values()) {
        const { target, owners } = group
        if (!target.key) group.id = ++this.next
        await this.install(group, send)
        if (target.key && [...owners.values()].some(o => o.priming)) {
          const initial = await prime(registration(target, group.id, true, false, undefined, true), target.key)
          this.deliver(initial, [group])
        }
      }
      this.channel.check()
      this.channel.restore = undefined
      this.backoff = 100
      this.announce(READY)
    } catch (error) {
      this.channel.fail(error)
      throw error
    } finally {
      this.restoring = false
    }
  }

  async watch (bytes: Buffer, invalidate: () => void) {
    const listener = new InvalidationListener<K, V>()
    const target = keyTarget(this.channel.keys.fromFrame(bytes))
    for (const type of [...Object.values(event.MapEventType), RESET]) listener.on(type, invalidate)
    await this.queue(listener, target, true)
    return () => this.removeInternal(listener, target)
  }

  subscribe (listener: Listener<K, V>, selector?: Selector<K>, lite = false, signal?: AbortSignal) {
    this.internal.add(listener)
    return this.change(listener, selector, lite, signal)
  }

  async detach (listener: Listener<K, V>) {
    listener.removeAllListeners()
    if (this.closed) return
    const targets = [...this.groups.values()].filter(g => g.owners.has(listener))
    for (const group of targets) await this.removeInternal(listener, group.target)
  }

  private async removeInternal (listener: Listener<K, V>, target: Target) {
    listener.removeAllListeners()
    if (this.closed) return
    const generation = this.generation
    try {
      await this.queue(listener, target)
    } catch (error) {
      // A lost ACK cannot leave a disposed owner in the restore set.
      const group = this.groups.get(target.name)
      if (!group?.owners.delete(listener)) return
      if (group.owners.size) return
      this.groups.delete(target.name)
      if (generation === this.generation) this.channel.fail(error)
    }
  }

  close () {
    this.closed = true
    clearTimeout(this.retry)
    this.routes.clear()
    this.groups.clear()
  }
}
