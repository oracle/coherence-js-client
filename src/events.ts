/*
 * Copyright (c) 2020, 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import {EventEmitter} from 'events'
import {EventProjection} from './event-projection'
import type {extractor} from './extractors'
import {filter} from './filters'
import {MapEventResponse, MapListenerRequest, MapListenerResponse} from './grpc/messages_pb'
import {NamedCache, NamedMap} from './named-cache-client'
import {util} from './util'
import {ListenerStream, type ListenerCall, type ListenerClient} from './listener-stream'
import {primeListener} from './listener-prime'
import {onConnectionLoss, afterWithdrawal, withdraw} from './connection-lifecycle'
import {deserializeKey, type KeyIdentity, type KeySpace} from './key-identity'
import type {Session} from './session'

// Node wraps once handlers in rawListeners. Invoke each wrapper independently
// so a throwing or rejected callback cannot block another subscription.
export function notify (listener: EventEmitter, type: string, ...values: unknown[]): void {
  const warn = (error: unknown) => process.emitWarning(error instanceof Error ? error : String(error))
  for (const handler of listener.rawListeners(type)) {
    try {
      const result = handler.apply(listener, values)
      if (result) Promise.resolve(result).catch(warn)
    } catch (error) {
      warn(error)
    }
  }
}

/** @internal A detached event, independent of the transport envelope. */
export interface EntryChange {
  id: number
  key: Uint8Array
  newValue?: Uint8Array
  oldValue?: Uint8Array
  transformed: boolean
  priming: boolean
  synthetic: boolean
  expired: boolean
}

export namespace event {

  import Filter = filter.Filter

  /** The original key and metadata with server-extracted values. */
  export interface ProjectedEvent<K, R> {
    readonly name: string
    readonly type: MapEventType
    readonly key: K
    readonly oldValue: R | null
    readonly newValue: R | null
    readonly synthetic: boolean
    readonly priming: boolean
    readonly expired: boolean | undefined
  }

  export interface ProjectionSubscription {
    /** Remove this callback, waiting for the server when it is the last one. */
    close (signal?: AbortSignal): Promise<void>
  }

  export interface MapListenerOptions {
    /** Forwarded to Node's EventEmitter. */
    captureRejections?: boolean
    /** Ask for the current value on each server subscription for a single key. */
    priming?: boolean
    /** gRPC: refresh each new listener privately, or retain shared subscription
     * priming (the default). Requires priming: true. Native Extend already
     * refreshes each new owner independently. */
    primingMode?: 'shared' | 'listener'
  }

  /**
   * EventEmitter implementation to receive {@link MapEvent}s.
   */
  export class MapListener<K, V> extends EventEmitter {
    private readonly requestPriming: boolean
    private readonly mode: 'shared' | 'listener'

    constructor (options: MapListenerOptions = {}) {
      super(options)
      if (options.priming !== undefined && typeof options.priming !== 'boolean') {
        throw new TypeError('priming must be a boolean')
      }
      this.requestPriming = options.priming ?? false
      if (options.primingMode !== undefined &&
          (!this.requestPriming || !['shared', 'listener'].includes(options.primingMode))) {
        throw new TypeError('primingMode must be shared or listener and requires priming: true')
      }
      this.mode = options.primingMode ?? 'shared'
    }

    /** Whether this listener requests a priming event on a key subscription. */
    get priming (): boolean { return this.requestPriming }
    get primingMode (): 'shared' | 'listener' { return this.mode }
  }

  export class MapEvent<K = any, V = any> {
    /**
     * This event indicates that an entry has been added to the map.
     */
    static readonly ENTRY_INSERTED = 1

    /**
     * This event indicates that an entry has been updated in the map.
     */
    static readonly ENTRY_UPDATED = 2

    /**
     * This event indicates that an entry has been removed from the map.
     */
    static readonly ENTRY_DELETED = 3

    /**
     * Serialized representation of the cache key associated with this event.
     */
    protected keyBytes: Uint8Array

    /** @internal Validate the original frame without materializing event values. */
    keyIdentity (space: KeySpace): KeyIdentity {
      return space.fromBytes(this.keyBytes)
    }

    /**
     * Serialized representation of the new cache value associated with this event.
     */
    protected newValueBytes?: Uint8Array
    /**
     * Serialized representation of the old cache value associated with this event.
     */
    protected oldValueBytes?: Uint8Array

    /**
     * The {@link util.Serializer} to use to deserialize in-bound `MapEvents`.
     */
    protected serializer: util.Serializer

    /**
     * Constructs a new `MapEvent`
     *
     * @param source             the event source
     * @param mapEventResponse   the server event
     * @param serializer         the {@link util.Serializer} to use to deserialize in-bound `MapEvents`.
     */
    constructor (source: NamedCache<K, V>, mapEventResponse: (MapEventResponse & { expired?: boolean }) | EntryChange, serializer: util.Serializer) {
      this._name = source.name
      this._source = () => source
      this.serializer = serializer
      if (!('getId' in mapEventResponse)) {
        this._id = mapEventResponse.id
        this.transformed = mapEventResponse.transformed
        this._synthetic = mapEventResponse.synthetic
        this._priming = mapEventResponse.priming
        this.expired = mapEventResponse.expired
        this.keyBytes = Buffer.from(mapEventResponse.key)
        this.newValueBytes = mapEventResponse.newValue && Buffer.from(mapEventResponse.newValue)
        this.oldValueBytes = mapEventResponse.oldValue && Buffer.from(mapEventResponse.oldValue)
        return
      }
      this._id = mapEventResponse.getId()
      this.transformed = mapEventResponse.getTransformationstate() === MapEventResponse.TransformationState.TRANSFORMED
      this._synthetic = mapEventResponse.getSynthetic()
      this._priming = mapEventResponse.getPriming()
      this.expired = mapEventResponse.expired
      this.keyBytes = mapEventResponse.getKey_asU8()
      this.newValueBytes = mapEventResponse.getNewvalue_asU8()
      this.oldValueBytes = mapEventResponse.getOldvalue_asU8()
    }

    /** Whether the proxy projected the event values for selected filters. */
    readonly transformed: boolean

    private readonly _synthetic: boolean
    private readonly _priming: boolean

    /** Whether the server generated this event internally. */
    get synthetic (): boolean { return this._synthetic }

    /** Whether the event supplies an initial value for a subscription. */
    get priming (): boolean { return this._priming }

    /** Server expiry indication on v1 and native Extend. The v0 protocol carries no expiry flag. */
    readonly expired: boolean | undefined

    /**
     * The name of cache from which the event originated.
     */
    protected _name: string

    /**
     * Return the cache name from which the event originated.
     *
     * @return the cache name from which the event originated
     */
    get name (): string {
      return this._name
    }

    /**
     * The event source.
     */
    protected _source: () => NamedCache<K, V> // this is a function vs a direct reference to avoid circularity errors when converting to JSON

    /**
     * Return the event source.
     *
     * @return the event source
     */
    get source (): NamedCache<K, V> {
      return this._source()
    }

    /**
     * Event id; may be one of {@link ENTRY_INSERTED}, {@link ENTRY_UPDATED}, or {@link ENTRY_DELETED}.
     */
    protected _id: number

    /**
     * Return the event ID.
     * This may be one of:
     * - {@link MapEvent.ENTRY_INSERTED}
     * - {@link MapEvent.ENTRY_UPDATED}
     * - {@link MapEvent.ENTRY_DELETED}
     *
     * @return the event ID
     */
    get id (): number {
      return this._id
    }

    /**
     * Return a `string` description of the event ID.
     *
     * @param eventId  the event ID
     *
     * @return a `string` description of the event ID
     */
    private static getDescription (eventId: number): string {
      switch (eventId) {
        case MapEvent.ENTRY_INSERTED:
          return 'insert'

        case MapEvent.ENTRY_UPDATED:
          return 'update'

        case MapEvent.ENTRY_DELETED:
          return 'delete'

        default:
          return '<unknown: ' + eventId + '>'
      }
    }

    /**
     * The deserialized key.
     */
    protected _key?: K

    /**
     * Return the key for the entry generating the event.
     *
     * @return the key for the entry generating the event
     */
    get key (): K {
      if (this._key === undefined) {
        this._key = deserializeKey<K>(this.serializer, this.keyBytes)
      }
      if (this._key == null) {
        throw new Error('unable to deserialize key using format: ' + this.serializer.format)
      }
      return this._key
    }

    /**
     * The deserialized new value.
     */
    protected _newValue?: V

    /**
     * Return the new value for the entry generating the event.
     *
     * @return the new value, if any, for the entry generating the event
     */
    get newValue (): V | undefined {
      if (this._newValue === undefined && this.newValueBytes) {
        this._newValue = this.serializer.deserialize(this.newValueBytes)
      }
      return this._newValue
    }

    /**
     * The deserialized old value.
     */
    protected _oldValue?: V

    /**
     * Return the old value for the entry generating the event.
     *
     * @return the old value, if any, for the entry generating the event
     */
    get oldValue (): V | undefined {
      if (this._oldValue === undefined && this.oldValueBytes) {
        this._oldValue = this.serializer.deserialize(this.oldValueBytes)
      }
      return this._oldValue
    }

    /**
     * Return a `string` description for the event.
     * This may be one of:
     * - `inserted`
     * - `updated`
     * - `deleted`
     *
     * @return a `string` description for the event
     */
    get description (): string {
      return MapEvent.getDescription(this._id)
    }
  }

  /** Gaps invalidate local state. READY follows the last recovery acknowledgement.
   * It does not imply that events missed during the gap were replayed. */
  export enum ListenerLifecycleEvent {
    RESET = 'listener_reset',
    READY = 'listener_ready'
  }

  type Group<K, V> = {
    target: util.ListenerTarget
    listeners: Map<MapListener<K, V>, boolean>
    lite: boolean
    priming: boolean
    filterId: number
  }

  /** @internal One listener stream per cache handle. Committed memberships survive
   * reconnects. Routes belong only to the active stream, including provisional
   * registrations that may receive events before their subscription ACK. */
  export class MapEventsManager<K, V> {
    private readonly reqFactory: util.RequestFactory<K, V>
    private readonly groups = new Map<string, Group<K, V>>()
    private readonly routes = new Map<string, Group<K, V>>()
    private readonly primes = new Set<ListenerStream>()
    private current?: ListenerStream
    private restored = false
    private retry?: NodeJS.Timeout
    private retryDelay = 100
    private closed = false
    private generation = 0
    private readonly detachLoss: () => void

    constructor (private readonly namedMap: NamedMap<K, V>, private readonly session: Session,
                 private readonly client: ListenerClient, private readonly serializer: util.Serializer,
                 private readonly emitter: EventEmitter) {
      this.reqFactory = new util.RequestFactory(namedMap.name, session.scope, serializer)
      this.detachLoss = onConnectionLoss(session, this.onDisconnect)
      session.on(SessionLifecycleEvent.RECONNECTED, this.onReconnect)
      this.open()
    }

    private readonly onDisconnect = () => this.current?.fail(new Error('Listener stream disconnected'))
    private readonly onReconnect = () => { if (!this.closed) this.open() }

    private open (): ListenerStream {
      if (this.closed) throw new Error('Listener manager closed')
      if (this.current) return this.current
      clearTimeout(this.retry)
      const { readyTimeoutInMillis, requestTimeoutInMillis } = this.session.options
      this.generation++
      this.current = ListenerStream.open(this.client, readyTimeoutInMillis, requestTimeoutInMillis,
        this.reqFactory.mapEventSubscribe(), response => this.handleResponse(response),
        stream => this.restore(stream), error => this.lost(error))
      return this.current
    }

    async ensureStream (): Promise<ListenerCall> {
      return this.open().ready
    }

    private lost (error: Error): void {
      this.cancelPrimes(error)
      this.current = undefined
      this.restored = false
      this.routes.clear()
      if (this.closed) return
      // A stream can fail on a healthy channel without a session reconnect.
      this.retry = setTimeout(this.onReconnect, this.retryDelay)
      this.retry.unref()
      this.retryDelay = Math.min(this.retryDelay * 2, 5000)
      withdraw(this.session, () => {
        this.emitter.emit(ListenerLifecycleEvent.RESET, error)
        this.signal(this.groups.values(), ListenerLifecycleEvent.RESET)
      })
    }

    private async restore (stream: ListenerStream): Promise<void> {
      for (const group of this.groups.values()) {
        await this.subscribe(stream, group)
      }
      // A near reader can close while its registration (or a later ACK)
      // is outstanding. Retire any orphaned all-entry route before queued
      // operations can register another listener for that selector.
      for (const group of this.routes.values()) {
        if (!group.listeners.size) await this.unsubscribe(stream, group)
      }
      // All ordinary subscriptions are acknowledged before refreshing active
      // owners. Keep samples private until the whole generation is restored.
      const samples: Array<[Group<K, V>, MapEventResponse]> = []
      for (const group of this.groups.values()) {
        if ([...group.listeners.keys()].some(listener => this.targeted(listener))) {
          samples.push([group, await this.prime(stream, group.target)])
        }
      }
      stream.check()
      this.restored = true
      this.retryDelay = 100
      for (const [group, change] of samples) {
        const owners = [...group.listeners.keys()]
        for (const listener of owners) {
          if (this.targeted(listener)) this.deliverPrime(stream, group, listener, change)
        }
      }
      stream.check()
      this.signal(this.groups.values(), ListenerLifecycleEvent.READY)
    }

    private signal (groups: Iterable<Group<K, V>>, type: ListenerLifecycleEvent): void {
      const listeners = new Set<MapListener<K, V>>()
      for (const group of groups) {
        for (const listener of group.listeners.keys()) listeners.add(listener)
      }
      this.deliver(listeners, type, () => this.generation)
    }

    handleResponse (response: MapListenerResponse): void {
      const change = response.getEvent()
      const name = this.namedMap.name
      if (change) {
        this.dispatch(change)
      } else if (response.getDestroyed()?.getCache() === name) {
        this.cancelPrimes(new Error('Cache destroyed during targeted priming'))
        this.emitter.emit(MapLifecycleEvent.DESTROYED, name)
      } else if (response.getTruncated()?.getCache() === name) {
        this.cancelPrimes(new Error('Cache truncated during targeted priming'))
        this.emitter.emit(MapLifecycleEvent.TRUNCATED, name)
      } else {
        this.current?.acknowledge(response)
      }
    }

    // A user callback can immediately read a front, including on RESET.
    // Process all local invalidations before calling any user listener.
    private deliver (listeners: Iterable<MapListener<K, V>>, type: string, value: () => unknown): void {
      const users: MapListener<K, V>[] = []
      for (const listener of listeners) {
        if (listener instanceof InvalidationListener) notify(listener, type, value())
        else users.push(listener)
      }
      const generation = this.generation
      const deliver = () => {
        for (const listener of users) {
          if (this.closed || generation !== this.generation) return
          notify(listener, type, value())
        }
      }
      if (type === ListenerLifecycleEvent.RESET) afterWithdrawal(this.session, deliver)
      else deliver()
    }

    private dispatch (change: MapEventResponse): void {
      const type = [undefined, MapEventType.INSERT, MapEventType.UPDATE, MapEventType.DELETE][change.getId()]
      if (!type || !change.getKey_asU8().length) {
        this.current?.fail(new Error('Invalid map event'))
        return
      }
      const targets = new Set(change.getFilteridsList().map(id => 'filter:' + id))
      // The server sends a separate original event for the same key. A projection
      // with missing or retired filter IDs has no recipient.
      if (change.getTransformationstate() !== MapEventResponse.TransformationState.TRANSFORMED) {
        targets.add('key:' + Buffer.from(change.getKey_asU8()).toString('base64'))
      }
      // Snapshot recipients before callbacks. One listener may match several
      // routes, including a subscription still awaiting acknowledgement.
      const listeners = new Set<MapListener<K, V>>()
      for (const target of targets) {
        for (const listener of this.routes.get(target)?.listeners.keys() ?? []) {
          if (!change.getPriming() || !this.targeted(listener)) listeners.add(listener)
        }
      }
      this.deliver(listeners, type, () => new MapEvent(this.namedMap, change, this.serializer))
    }

    async listenProjected<R> (predicate: Filter | null, property: extractor.ValueExtractor,
                              callback: (change: ProjectedEvent<K, R>) => void, signal?: AbortSignal): Promise<ProjectionSubscription> {
      signal?.throwIfAborted()
      if (typeof callback !== 'function') throw new TypeError('Expected a projection callback')
      const target = this.reqFactory.eventTarget(new EventProjection(predicate, property))
      const listener = new MapListener<K, V>()
      for (const type of Object.values(MapEventType)) {
        listener.on(type, (change: MapEvent<K, R>) => {
          if (!change.transformed) return
          return callback({
            name: change.name, type, synthetic: change.synthetic, priming: change.priming, expired: change.expired,
            get key () { return change.key },
            get oldValue () { return change.oldValue ?? null },
            get newValue () { return change.newValue ?? null }
          })
        })
      }
      await this.change(listener, target, false, signal)
      return {
        close: async signal => {
          if (!this.closed) await this.change(listener, target, undefined, signal)
        }
      }
    }

    async registerKeyListener (listener: MapListener<K, V>, key: K, lite = false, signal?: AbortSignal): Promise<void> {
      return this.change(listener, this.reqFactory.listenerTarget(key), lite, signal)
    }

    async removeKeyListener (listener: MapListener<K, V>, key: K, signal?: AbortSignal): Promise<void> {
      return this.change(listener, this.reqFactory.listenerTarget(key), undefined, signal)
    }

    private eventFilter (predicate: Filter | null): filter.MapEventFilter<K, V> {
      return predicate instanceof filter.MapEventFilter
        ? predicate
        : new filter.MapEventFilter(filter.MapEventFilter.ALL, predicate ?? filter.AlwaysFilter.INSTANCE)
    }

    private filterTarget (predicate: Filter | null) {
      return predicate instanceof EventProjection
        ? this.reqFactory.eventTarget(predicate)
        : this.reqFactory.listenerTarget(this.eventFilter(predicate))
    }

    async registerFilterListener (listener: MapListener<K, V>, predicate: Filter | null, lite = false, signal?: AbortSignal): Promise<void> {
      if (listener.priming) throw new TypeError('Priming requires a single key')
      return this.change(listener, this.filterTarget(predicate), lite, signal)
    }

    async removeFilterListener (listener: MapListener<K, V>, predicate: Filter | null, signal?: AbortSignal): Promise<void> {
      return this.change(listener, this.filterTarget(predicate), undefined, signal)
    }

    /** @internal Retired generations must not be restored on reconnect.
     * Normally detach with an ACK, preserving other users of equal selectors. */
    async detachView (listener: MapListener<K, V>, selectors: Filter[], timeout: number): Promise<void> {
      const stream = this.current
      // A cancelled registration may never have left the queue. Do not put
      // its cleanup behind a different subscriber's outstanding request.
      if (![...this.groups.values()].some(group => group.listeners.has(listener))) return
      // No mode changes can run until restore finishes. A near reader owns
      // only one lite membership, so removing it cannot change a sibling's
      // wire mode. Never wait for (or cancel) a reconnect just to close it.
      if (!this.restored && listener instanceof InvalidationListener) {
        this.forget(listener)
        return
      }
      // A lost unsubscribe ACK must not strand a retired generation in the
      // restore set. Only the stream carrying that request may be failed.
      const timer = setTimeout(() => stream?.fail(new Error('View unsubscribe timed out')), timeout)
      try {
        for (const selector of selectors) {
          if (!stream || stream !== this.current) break
          await this.removeFilterListener(listener, selector)
        }
      } catch {
        // A rejected unsubscribe leaves server state uncertain. Recover only
        // the memberships that still have consumers.
        stream?.fail(new Error('View unsubscribe failed'))
      } finally {
        clearTimeout(timer)
      }
      this.forget(listener)
    }

    /** @internal Remove one near-reader membership without disturbing a shared
     * full key listener. During restore the retiring reader can leave immediately. */
    async detachKey (listener: InvalidationListener<K, V>, bytes: Buffer): Promise<void> {
      const stream = this.current
      try {
        if (stream && this.restored) await this.change(listener, { kind: 'key', bytes }, undefined)
      } catch {
        stream?.fail(new Error('Near key unsubscribe failed'))
      } finally {
        this.forget(listener)
      }
    }

    /** @internal The key was captured before the asynchronous fill started. */
    watchKey (listener: InvalidationListener<K, V>, bytes: Buffer): Promise<void> {
      return this.change(listener, { kind: 'key', bytes }, true)
    }

    private forget (listener: MapListener<K, V>): void {
      for (const [id, group] of this.groups) {
        if (!group.listeners.delete(listener)) continue
        if (!group.listeners.size) this.groups.delete(id)
        else group.lite = !Array.from(group.listeners.values()).includes(false)
      }
    }

    // The v0 proxy maintains one record per equal filter. Share the exact wire
    // selector and request full events as long as any member needs values.
    private change (listener: MapListener<K, V>, target: util.ListenerTarget, lite?: boolean, signal?: AbortSignal): Promise<void> {
      const id = target.kind + ':' + target.bytes.toString('base64')
      const stream = this.open()
      return stream.run(async () => {
        const prior = this.groups.get(id)
        if (prior?.listeners.get(listener) === lite) return
        const refresh = lite !== undefined && !prior?.listeners.has(listener) && this.targeted(listener)
        const listeners = new Map(prior?.listeners)
        if (lite === undefined) listeners.delete(listener)
        else listeners.set(listener, lite)
        const next = {
          target, listeners, filterId: 0,
          lite: !Array.from(listeners.values()).includes(false),
          priming: Array.from(listeners.keys()).some(member => member.priming && !this.targeted(member))
        }
        if (prior && listeners.size && prior.lite === next.lite && prior.priming === next.priming) {
          const sample = refresh ? await this.prime(stream, target) : undefined
          stream.check()
          prior.listeners = listeners
          if (sample) this.deliverPrime(stream, prior, listener, sample)
          return
        }
        await this.replace(stream, id, prior, next, refresh ? listener : undefined)
      }, signal)
    }

    private targeted (listener: MapListener<K, V>): boolean {
      return listener.priming && listener.primingMode === 'listener'
    }

    private cancelPrimes (error: Error): void {
      for (const stream of this.primes) stream.fail(error)
    }

    private async prime (stream: ListenerStream, target: util.ListenerTarget): Promise<MapEventResponse> {
      stream.check()
      const { readyTimeoutInMillis, requestTimeoutInMillis } = this.session.options
      const sample = await primeListener(this.client, readyTimeoutInMillis, requestTimeoutInMillis,
        this.reqFactory.mapEventSubscribe(), this.reqFactory.listenerRequest(target, true, false, undefined, true), this.primes)
      stream.check()
      return sample
    }

    private deliverPrime (stream: ListenerStream, group: Group<K, V>, listener: MapListener<K, V>, change: MapEventResponse): void {
      stream.check()
      if (this.current !== stream || !group.listeners.has(listener) ||
          this.groups.get('key:' + group.target.bytes.toString('base64')) !== group) return
      this.deliver([listener], MapEventType.UPDATE, () => new MapEvent(this.namedMap, change, this.serializer))
    }

    private async unsubscribe (stream: ListenerStream, group: Group<K, V>): Promise<void> {
      const request = this.reqFactory.listenerRequest(group.target, false, group.lite, group.filterId, group.priming)
      // The server can stop delivering before the unsubscribe ACK arrives.
      // Suspend readers before dispatch without announcing a mode change to
      // public listeners until the server confirms it.
      const readers = [...group.listeners.keys()].filter(listener => listener instanceof InvalidationListener)
      for (const reader of readers) notify(reader, ListenerLifecycleEvent.RESET, this.generation)
      try {
        await stream.send(request, error => {
          if (!error) this.routes.delete(this.route(group))
        })
        stream.check()
      } catch (error) {
        // A denied request leaves the original route in force. A transport
        // failure retires the stream and requires fresh subscription ACKs.
        if (this.current === stream) {
          for (const reader of readers) notify(reader, ListenerLifecycleEvent.READY, this.generation)
        }
        throw error
      }
    }

    private async replace (stream: ListenerStream, id: string, prior: Group<K, V> | undefined, next: Group<K, V>, refresh?: MapListener<K, V>): Promise<void> {
      if (prior) {
        await this.unsubscribe(stream, prior)
        if (!next.listeners.size) {
          this.groups.delete(id)
          return
        }
        this.signal([prior], ListenerLifecycleEvent.RESET)
      }
      let subscribed = false
      // A new targeted owner is not committed, or eligible for ordinary events,
      // until its private refresh succeeds. Existing owners keep their route.
      const proposed = next.listeners
      if (refresh) {
        next.listeners = new Map(proposed)
        next.listeners.delete(refresh)
      }
      try {
        await this.subscribe(stream, next)
        subscribed = true
        const sample = refresh ? await this.prime(stream, next.target) : undefined
        stream.check()
        next.listeners = proposed
        this.groups.set(id, next)
        if (refresh && sample) this.deliverPrime(stream, next, refresh, sample)
        if (prior) this.signal([next], ListenerLifecycleEvent.READY)
      } catch (error) {
        // Retire an acknowledged provisional ordinary route before restoring
        // prior state. An unconfirmed cleanup requires a new stream generation.
        if (refresh && subscribed) await this.discardProvisional(stream, next)
        // If the proxy rejected a mode change after removing the old route,
        // restore the previously acknowledged membership before returning.
        if (prior && this.current === stream) await this.rollback(stream, prior)
        throw error
      }
    }

    private async discardProvisional (stream: ListenerStream, group: Group<K, V>): Promise<void> {
      if (this.current !== stream) return
      try {
        await this.unsubscribe(stream, group)
      } catch (error) {
        stream.fail(error as Error)
      }
    }

    private async rollback (stream: ListenerStream, prior: Group<K, V>): Promise<void> {
      try {
        await this.subscribe(stream, prior)
        stream.check()
        this.signal([prior], ListenerLifecycleEvent.READY)
      } catch (error) {
        stream.fail(error as Error)
      }
    }

    private route (group: Group<K, V>): string {
      return group.target.kind === 'filter' ? 'filter:' + group.filterId : 'key:' + group.target.bytes.toString('base64')
    }

    private async subscribe (stream: ListenerStream, group: Group<K, V>): Promise<void> {
      stream.check()
      const request = this.reqFactory.listenerRequest(group.target, true, group.lite, undefined, group.priming)
      group.filterId = request.getFilterid()
      const route = this.route(group)
      this.routes.set(route, group)
      // grpc-js may deliver another event in the same turn as a rejection.
      await stream.send(request, error => {
        if (error) this.routes.delete(route)
      })
      stream.check()
    }

    closeEventStream (): void {
      if (this.closed) return
      this.closed = true
      clearTimeout(this.retry)
      this.session.removeListener(SessionLifecycleEvent.RECONNECTED, this.onReconnect)
      this.detachLoss()
      this.current?.fail(new Error('Listener manager closed'))
      this.cancelPrimes(new Error('Listener manager closed'))
      this.groups.clear()
    }
  }

  /**
   * Cache lifecycle events.
   */
  export enum MapLifecycleEvent {
    /**
     * Raised when a cache is destroyed.
     */
    DESTROYED = 'map_destroyed',

    /**
     * Raised when a cache is truncated.
     */
    TRUNCATED = 'map_truncated',

    /**
     * Raised when a cache is released.
     */
    RELEASED = 'map_released'
  }

  export enum MapEventType {
    INSERT = 'insert',
    UPDATE = 'update',
    DELETE = 'delete'
  }

  /**
   * Internal events for tracing request state.
   * @internal
   */
  export enum RequestStateEvent {
    /**
     * Raised when data is received from `gRPC`.
     */
    DATA = 'data',

    /**
     * Raised when the `gRPC` request has completed.
     */
    COMPLETE = 'end',

    /**
     * Raised if an error occurs at the `gRPC` layer.
     */
    ERROR = 'error'
  }

  /**
   * Internal Session lifecycle events
   * @internal
   */
  export enum SessionLifecycleEvent {
    CLOSED = 'session_closed',
    DISCONNECTED = 'session_disconnected',
    RECONNECTED = 'session_reconnected',
    CONNECTED = 'session_connected'
  }
}

/** @internal Process invalidations before reentrant reads from public callbacks. */
export class InvalidationListener<K, V> extends event.MapListener<K, V> {}
