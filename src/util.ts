/*
 * Copyright (c) 2022, 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { QueryIterator } from './query-stream'
import { aggregator } from './aggregators'
import { extractor } from './extractors'
import { filter } from './filters'
import { checkNumber, JsonIntegerKey, reviveKeyNumber } from './json-key'
import { deserializeKey, serializeKey, validateJsonKey } from './key-identity'
import { JsonBulkTargets } from './json-bulk-targets'
import { validateJsonControl } from './json-control'
import { isDeepStrictEqual } from 'node:util'
import { BinaryQuantIndex } from './vectors'
import {
  AddIndexRequest,
  AggregateRequest,
  ClearRequest,
  ContainsEntryRequest,
  ContainsKeyRequest,
  ContainsValueRequest,
  DestroyRequest, Entry,
  EntrySetRequest,
  GetAllRequest,
  GetRequest,
  InvokeAllRequest,
  InvokeRequest, IsEmptyRequest, IsReadyRequest,
  KeySetRequest,
  MapListenerRequest,
  PageRequest, PutAllRequest,
  PutIfAbsentRequest,
  PutRequest,
  RemoveIndexRequest,
  RemoveMappingRequest,
  RemoveRequest,
  ReplaceMappingRequest,
  ReplaceRequest, SizeRequest, TruncateRequest,
  ValuesRequest
} from './grpc/messages_pb'
import { MapEntry, NamedCacheClient } from './named-cache-client'
import type { EventProjection } from './event-projection'
import type { ControlKind } from './pof-controls'
import { processor } from './processors'
import Decimal from "decimal.js";

function sameKey (a: unknown, b: unknown): boolean {
  return a === b || (a instanceof JsonIntegerKey && b instanceof JsonIntegerKey && a.value === b.value)
}

export namespace util {

  /**
   * A drop-in replacement for the default ECMA Map implementation that uses
   * hashes keys based on the string view of an Object.
   *
   * Unlike the default ECMA Map implementation, this version does not maintain
   * insertion order and does not make any guarantees on iteration order nor does
   * enforce key identity equivalency when attempting to look up a mapping.  This allows
   * this implementation to store and compare objects that are equal, but not necessarily
   * the same instance.
   *
   * The hashing algorithm is based on that of Java's HashMap.
   *
   * @typeParam K  the type of the key
   * @typeParam V  the type of the value
   */
  export class HashMap<K, V> implements Map<K, V> {

    /**
     * @inheritDoc
     */
    readonly [Symbol.toStringTag]: string = 'HashMap'

    /**
     * The buckets for storing key/value pairs.
     * The outer array is the bucket location, with the inner array being
     * the bucket for the entries.
     */
    protected readonly buckets: [K, V][][]

    /**
     * Constructs a new Map.
     *
     * @param size      the number of buckets to spread entries across
     * @param iterable  initial entries to add to the map.
     */
    constructor (size: number = 32, iterable?: Iterable<[K, V]>) {
      this.buckets = []
      for (let i = 0; i < size; i++) {
        this.buckets.push([])
      }
      if (iterable) {
        for (const element of iterable) {
          this.set(element[0], element[1])
        }
      }
    }

    /**
     * The current size of this map.
     */
    protected _size: number = 0

    /**
     * @inheritDoc
     */
    get size () {
      return this._size
    }

    /**
     * Hashing function.
     *
     * @param str the string to hash
     * @hidden
     */
    private static hash (str: string): number {
      let hash = 0
      if (str.length == 0) return hash
      for (let i = 0; i < str.length; i++) {
        let char = str.charCodeAt(i)
        hash = ((hash << 5) - hash) + char
        hash = hash & hash // Convert to 32bit integer
      }
      return hash
    }

    /**
     * @inheritDoc
     */
    set (key: K, value: V): this {
      const bucket = this.buckets[this.getBucket(key)]
      const existing = bucket.find(entry => sameKey(entry[0], key))
      if (existing) {
        existing[1] = value
      } else {
        bucket.push([key, value])
        this._size++
      }
      return this
    }

    /**
     * @inheritDoc
     */
    forEach (callbackFn: (value: V, key: K, map: Map<K, V>) => void, thisArg?: any): void {
      const entries = this.entries()
      if (thisArg) {
        callbackFn.bind(thisArg)
      }
      for (const entry of entries) {
        callbackFn(entry[1], entry[0], this)
      }
    }

    /**
     * Returns a boolean asserting whether a value has been associated to the key in the Map object or not.
     *
     * @param key  the key of the element to test for presence in the Map object
     *
     * @return `true` if the key is currently associated with a value within the map, otherwise returns `false`
     */
    has (key: K): boolean {
      const bucket = this.buckets[this.getBucket(key)]
      return bucket.find(entry => sameKey(entry[0], key)) !== undefined
    }

    /**
     * @inheritDoc
     */
    entries (): MapIterator<[K, V]> {
      return new EntryIterator(this.buckets)
    }

    values (): MapIterator<V> {
      return new ValueIterator(this.buckets)
    }



    /**
     * @inheritDoc
     */
    keys (): MapIterator<K> {
      return new KeyIterator(this.buckets)
    }

    /**
     * @inheritDoc
     */
    get (key: K): V | undefined {
      const bucket = this.buckets[this.getBucket(key)]
      const existing = bucket.find(entry => sameKey(entry[0], key))
      return existing ? existing[1] : undefined
    }

    /**
     * @inheritDoc
     */
    clear (): void {
      for (let i = 0, len = this.buckets.length; i < len; i++) {
        this.buckets[i] = []
      }
      this._size = 0
    }

    /**
     * @inheritDoc
     */
    delete (key: K): boolean {
      const bucket = this.buckets[this.getBucket(key)]
      const existing = bucket.find(entry => sameKey(entry[0], key))
      if (existing) {
        bucket.splice(bucket.indexOf(existing), 1)
        this._size--
        return true
      }
      return existing !== undefined
    }

    /**
     * @inheritDoc
     */
    [Symbol.iterator] (): MapIterator<[K, V]> {
      return this.entries()
    }

    /**
     * Helper function to obtain the bucket to store the key/value pair in.
     *
     * @param key  the key to obtain the bucket for
     * @hidden
     */
    private getBucket (key: any) {
      return Math.abs(HashMap.hash(String(key)) % this.buckets.length)
    }
  }

  /**
   * This is a local implementation of {@link RemoteSet} for cases when entries are cannot
   * be scrolled through on the server and must instead be cached on the client.
   */
  export class LocalSet<T> implements RemoteSet<T> {

    /**
     * Element storage.
     */
    private readonly map: Map<T, boolean>

    /**
     * Constructs a new `LocalSet`.
     *
     * @param sizeOrIndex  initial bucket count or an index preserving server order or wire key identity
     * @param iterable
     */
    constructor (sizeOrIndex: number | Map<T, boolean> = 32, iterable?: Iterable<T>) {
      this.map = typeof sizeOrIndex === 'number' ? new HashMap<T, boolean>(sizeOrIndex) : sizeOrIndex
      if (iterable) {
        for (const element of iterable) {
          this.map.set(element, true)
        }
      }
    }

    /**
     * @inheritDoc
     */
    get size () {
      return Promise.resolve(this.map.size)
    }

    /**
     * @inheritDoc
     */
    clear (): Promise<boolean> {
      return Promise.resolve(false)
    }

    /**
     * Adds value to the Set object. Returns the Set object.
     *
     * @param val  the value of the element to add to the Set object
     *
     * @return this
     * @hidden
     */
    add (val: T): LocalSet<T> {
      this.map.set(val, true)
      return this
    }

    /**
     * @inheritDoc
     */
    delete (val: T): Promise<boolean> {
      return Promise.resolve(false)
    }

    /**
     * @inheritDoc
     */
    has (val: T): Promise<boolean> {
      return Promise.resolve(this.map.has(val))
    }

    /**
     * @inheritDoc
     */
    [Symbol.iterator] (): IterableIterator<T> {
      return this.map.keys()
    }

    /**
     * @inheritDoc
     */
    [Symbol.asyncIterator] (): IterableIterator<T> {
      return this.map.keys()
    }
  }

  /**
   * {@link IterableIterator} implementation for {@link HashMap} entries.
   */
  class EntryIterator<K, V> extends Iterator<[K, V], undefined> implements MapIterator<[K, V]> {

    /**
     * The buckets from the map this iterator will be processing.
     */
    protected readonly buckets: [K, V][][]

    /**
     * The current bucket index.
     */
    protected bucketsIdx: number = 0

    /**
     * The current index within the bucket.
     */
    protected bucketContentsIdx: number = 0

    /**
     * Constructs a new `EntryIterator`.
     *
     * @param buckets  the buckets to iterator over
     */
    constructor (buckets: [K, V][][]) {
      super()
      this.buckets = buckets
    }

    /**
     * @inheritDoc
     */
    next (): IteratorResult<[K, V], undefined> {
      const bc = this.buckets.length
      while (this.bucketsIdx < bc) {
        const bucket = this.buckets[this.bucketsIdx]
        if (this.bucketContentsIdx < bucket.length) {
          return {done: false, value: bucket[this.bucketContentsIdx++]}
        } else {
          this.bucketContentsIdx = 0
          this.bucketsIdx++
        }
      }
      return {done: true, value: undefined}
    }

    /**
     * @inheritDoc
     */
    [Symbol.iterator] (): MapIterator<[K, V]> {
      return this
    }

    [Symbol.dispose] (): void {
      this.bucketsIdx = this.buckets.length
    }
  }

  /**
   * {@link IterableIterator} implementation for {@link HashMap} keys.
   */
  class KeyIterator<K> extends Iterator<K, undefined> implements MapIterator<K> {

    /**
     * The wrapped {@link EntryIterator}.
     */
    protected readonly entryIterator: EntryIterator<K, any>

    /**
     * Constructs a new `EntryIterator`.
     *
     * @param buckets  the buckets to iterator over
     */
    constructor (buckets: [K, any][][]) {
      super()
      this.entryIterator = new EntryIterator<K, any>(buckets)
    }

    /**
     * @inheritDoc
     */
    next (): IteratorResult<K, undefined> {
      const result = this.entryIterator.next()
      return result.done ? result : {done: false, value: result.value[0]}
    }

    /**
     * @inheritDoc
     */
    [Symbol.iterator] (): MapIterator<K> {
      return this
    }

    [Symbol.dispose] (): void {
      this.entryIterator[Symbol.dispose]()
    }
  }

  /**
   * {@link IterableIterator} implementation for {@link HashMap} values.
   */
  class ValueIterator<V> extends Iterator<V, undefined> implements MapIterator<V> {

    /**
     * The wrapped {@link EntryIterator}.
     */
    protected readonly entryIterator: EntryIterator<any, V>

    /**
     * Constructs a new `EntryIterator`.
     *
     * @param buckets  the buckets to iterator over
     */
    constructor (buckets: [any, V][][]) {
      super()
      this.entryIterator = new EntryIterator<any, V>(buckets)
    }

    /**
     * @inheritDoc
     */
    next (): IteratorResult<V, undefined> {
      const result = this.entryIterator.next()
      return result.done ? result : {done: false, value: result.value[1]}
    }

    /**
     * @inheritDoc
     */
    [Symbol.iterator] (): MapIterator<V> {
      return this
    }

    [Symbol.dispose] (): void {
      this.entryIterator[Symbol.dispose]()
    }
  }

  /**
   * A `RemoteSet` is similar to the standard Javascript set, however, operations against it
   * *may* result in a network operation.  Also note, that no mutation is allowed aside from clearing all or removing
   * elements, though even in these cases removal may not be guaranteed; be sure to check the return value from the
   * `clear` and `delete` function to verify if deletion actually occurred.
   */
  export interface RemoteSet<T> {

    /**
     * Returns the number of values in the Set object.
     *
     * @return the number of values in the Set object
     */
    readonly size: Promise<number>

    /**
     * Removes all elements from the Set object.
     *
     * @returns a `Promise` resolving to `true` if the elements were removed from this set, otherwise resolves to `false`
     */
    clear (): Promise<boolean>

    /**
     * Removes the specified element from this set if it is present.
     *
     * @param value  the value to be removed from this set, if present
     *
     * @return a `Promise` resolving to `true` if the elements were removed from this set, otherwise resolves to `false`
     */
    delete (value: T): Promise<boolean>

    /**
     * Returns `true` if this set contains the specified element.
     *
     * @param value  whose presence in this set is to be tested
     *
     * @return a `Promise` resolving to `true` if set contains the value, or `false` if not
     */
    has (value: T): Promise<boolean>

    /**
     * The iterator over this set.
     *
     * @return a iterator over this set
     */
    [Symbol.iterator] (): IterableIterator<T>
  }

  /** The unfiltered cache collection. Each iteration owns its own paged query. */
  export interface PagedRemoteSet<T> extends RemoteSet<T>, AsyncIterable<T> {
    iterator (options?: { signal?: AbortSignal }): QueryIterator<T>
    [Symbol.asyncIterator] (): QueryIterator<T>
  }

  /**
   * A PagedSet provides the ability to page through the contents of a
   * cache a `page` at a time vs obtaining the entire result set.
   *
   * @typeParam K  the key type
   * @typeParam V  the value type
   * @typeParam T  depending on the implementation, `T` may be equivalent to `K`, `V`, or `MapEntry<K, V>`
   */
  abstract class PagedSet<K, V, T>
    implements PagedRemoteSet<T> {
    abstract iterator (options?: { signal?: AbortSignal }): QueryIterator<T>

    [Symbol.asyncIterator] (): QueryIterator<T> {
      return this.iterator()
    }

    /**
     * Logical identifier for page types.
     */
    [Symbol.toStringTag]: string | undefined
    /**
     * {@link NamedCache} reference to allow the manipulation of an underlying cache
     * while pages are processed.
     */
    protected readonly namedCache: NamedCacheClient<K, V>

    /**
     * Constructs a new `PageSet`.
     *
     * @param namedCache  the {@link NamedCache} to page through
     */
    protected constructor (namedCache: NamedCacheClient<K, V>) {
      this.namedCache = namedCache
    }

    /**
     * @inheritDoc
     */
    get size (): Promise<number> {
      return this.namedCache.size
    }

    /**
     * This is an unsupported operation.
     */
    clear (): Promise<boolean> {
      throw new Error('the clear operation is not supported')
    }

    /**
     * @inheritDoc
     */
    abstract delete (value: T): Promise<boolean>

    /**
     * @inheritDoc
     */
    abstract has (value: T): Promise<boolean>

    /**
     * @inheritDoc
     */
    [Symbol.iterator] (): IterableIterator<T> {
      throw new Error('only async iterator supported.')
    }
  }

  /**
   * A pageable collection of keys based on the provided `NamedCache<K, V>`.
   *
   * @typeParam K the key type of the named cache
   * @typeParam V the value type of the named cache
   * @internal
   */
  export class KeySet<K, V>
    extends PagedSet<K, V, K> {
    [Symbol.toStringTag]: string = 'KeySet'

    /**
     * Constructs a new `KeySet`.
     *
     * @param namedCache  the {@link NamedCache} to page through
     */
    constructor (namedCache: NamedCacheClient<K, V>) {
      super(namedCache)
    }

    /**
     * @inheritDoc
     */
    delete (key: K): Promise<boolean> {
      return new Promise((resolve) => {
        return this.namedCache.delete(key)
          .then((v) => {
            resolve(v != null || false)
          })
      })
    }

    /**
     * @inheritDoc
     */
    has (key: K): Promise<boolean> {
      return this.namedCache.has(key)
    }

    /**
     * Returns an async iterator for paging.
     *
     * @return an async iterator for paging
     */
    iterator (options: { signal?: AbortSignal } = {}) {
      return this.namedCache.pagedKeys(options.signal)
    }
  }

  /**
   * A pageable collection of {@link MapEntry}s based on the provided `NamedCache<K, V>`.
   *
   * @typeParam K  the key type of the named cache
   * @typeParam V  the value type of the named cache
   * @internal
   */
  export class EntrySet<K, V>
    extends PagedSet<K, V, MapEntry<K, V>> {
    [Symbol.toStringTag]: string = 'EntrySet'

    /**
     * Constructs a new `EntrySet`.
     *
     * @param namedCache  the {@link NamedCache} to page through
     */
    constructor (namedCache: NamedCacheClient<K, V>) {
      super(namedCache)
    }

    /**
     * @inheritDoc
     */
    delete (e: MapEntry<K, V>): Promise<boolean> {
      return this.namedCache.removeMapping(e.key, e.value)
    }

    /**
     * @inheritDoc
     */
    has (value: MapEntry<K, V>): Promise<boolean> {
      return new Promise((resolve, reject) => {
        return this.namedCache.hasEntry(value.key, value.value)
          .then((v) => {
            resolve(v)
          }).catch(e => reject(e))
      })
    }

    /**
     * Returns an async iterator for paging.
     *
     * @return an async iterator for paging
     */
    iterator (options: { signal?: AbortSignal } = {}) {
      return this.namedCache.pagedEntries(options.signal)
    }
  }

  /**
   * A pageable collection of values based on the provided `NamedCache<K, V>`.
   *
   * @typeParam K  the key type of the named cache
   * @typeParam V  the value type of the named cache
   * @internal
   */
  export class ValueSet<K, V>
    extends PagedSet<K, V, V> {
    [Symbol.toStringTag]: string = 'ValueSet'

    /**
     * Constructs  a new `ValueSet`.
     *
     * @param namedCache  the {@link NamedCache} to page through
     */
    constructor (namedCache: NamedCacheClient<K, V>) {
      super(namedCache)
    }

    /**
     * This is an unsupported operation.
     */
    delete (e: V): Promise<boolean> {
      throw new Error('delete not allowed on paged value set.')
    }

    /**
     * @inheritDoc
     */
    has (value: V): Promise<boolean> {
      return new Promise((resolve, reject) => {
        return this.namedCache.hasValue(value)
          .then((v) => {
            resolve(v)
          }).catch(e => reject(e))
      })
    }

    /**
     * Returns an async iterator for paging.
     *
     * @return an async iterator for paging
     */
    iterator (options: { signal?: AbortSignal } = {}) {
      return this.namedCache.pagedValues(options.signal)
    }
  }

  /**
   * A specialized {@link MapEntry} implementation that will lazily deserialize
   * keys/values upon request.
   * @internal
   */
  export class NamedCacheEntry<K, V>
    implements MapEntry<K, V> {

    /**
     * The deserialized key.
     */
    private _key!: K

    /**
     * @inheritDoc
     */
    get key (): K {
      if (this._key === undefined) {
        this._key = deserializeKey(this.serializer, this.keyBytes)
      }
      return this._key
    }

    /**
     * The raw key bytes.
     */
    private readonly keyBytes: Uint8Array

    /**
     * The raw value bytes.
     * @private
     */
    private readonly valueBytes: Uint8Array

    /**
     * The {@link Serializer} to use to deserialize the raw keys and values.
     * @private
     */
    private serializer: Serializer

    /**
     * Constructs a new `NamedCacheEntry`.
     *
     * @param keyBytes    the raw key bytes
     * @param valueBytes  the raw value bytes
     * @param serializer  the `Serializer` to use to deserialize the raw keys and values
     */
    constructor (keyBytes: Uint8Array, valueBytes: Uint8Array, serializer: Serializer) {
      this.keyBytes = keyBytes
      this.valueBytes = valueBytes
      this.serializer = serializer
    }

    /**
     * The deserialized value.
     */
    private _value!: V

    /**
     * @inheritDoc
     */
    get value (): V {
      if (this._value === undefined) {
        this._value = this.serializer.deserialize(this.valueBytes)
      }
      return this._value
    }
  }

  export interface Comparator {
    '@class': string;
  }

  /** @internal */
  export type ListenerTarget = { kind: 'filter' | 'key', bytes: Buffer }

  /**
   * A class to facilitate Request objects creation.
   * @hidden
   */
  export class RequestFactory<K, V> {
    /**
     * The cache this `RequestFactory` will be making requests for.
     */
    protected readonly cacheName: string

    /**
     * The cache this `RequestFactory` will be making requests for.
     */
    protected readonly scope: string

    /**
     * Unique uid generation for event callback subscriptions.
     */
    protected readonly uidPrefix: string

    /**
     * The next requestID to be used for subscribe requests.
     */
    protected nextRequestId: number = 0

    /**
     * The next filterID to be used for filter subscriptions.
     */
    protected nextFilterId: number = 0

    /**
     * The payload serializer.
     */
    private readonly _serializer: Serializer

    /**
     * Constructs a new `RequestFactory`.
     *
     * @param cacheName   the cache name
     * @param scope       the cache scope
     * @param serializer  the payload serializer
     */
    constructor (cacheName: string, scope: string, serializer: Serializer) {
      if (!cacheName) {
        throw new Error('cache name cannot be null or undefined')
      }
      this.cacheName = cacheName
      this._serializer = serializer
      this.scope = scope
      this.uidPrefix = '-' + cacheName + '-' + Date.now() + '-'
    }

    /**
     * Return the {@link Serializer} being used by this factory.
     */
    get serializer (): Serializer {
      return this._serializer
    }

    private control (kind: ControlKind, value: unknown, query = false): Buffer {
      if (this._serializer.format === 'json' && kind !== 'event' && value instanceof filter.MapEventFilter) throw new TypeError('Listener-only event filter')
      if (!query && value instanceof filter.KeyAssociatedFilter) {
        throw new TypeError('KeyAssociatedFilter is query-only')
      }
      return this._serializer.serializeControl
        ? this._serializer.serializeControl(kind, value, query)
        : this._serializer.serialize(value)
    }

    /**
     * Creates an aggregation request.
     * This can either be called with a single argument like `aggregate(EntryAggregator)` or like
     * `aggregate(Iterable<K> | Filter<V>, Aggregator)`
     */
    aggregate<R = any> (kfa: Iterable<K> | filter.Filter | aggregator.EntryAggregator<K, V, R>, agent?: aggregator.EntryAggregator<K, V, R>, preserveEmptyKeys = false): AggregateRequest {
      const request = new AggregateRequest()
      this.initRequest(request)
      request.setAggregator(this.control('aggregator', agent ?? kfa))
      if (!agent) return request

      const recording = this._serializer.format === 'pof' && agent instanceof aggregator.QueryRecorder
      if (kfa instanceof filter.Filter) {
        request.setFilter(this.control(recording ? 'recordFilter' : 'filter', kfa))
        return request
      }
      if (recording) throw new TypeError('POF QueryRecorder does not support explicit keys')
      const encode = batchKeyEncoder(this._serializer)
      for (const key of (kfa as Iterable<K>)) request.addKeys(encode(key))
      // v0 cannot distinguish no keys from an explicitly empty selection.
      // Let the server evaluate the aggregate's real empty-input result.
      if (!preserveEmptyKeys && request.getKeysList().length === 0) {
        request.setFilter(this.control('filter', filter.NeverFilter.INSTANCE))
      }

      return request
    }

    /**
     * Creates an {@link AddIndexRequest}.
     */
    addIndex (extractor: extractor.ValueExtractor | BinaryQuantIndex, sorted?: boolean, comparator?: Comparator): AddIndexRequest {
      if (extractor instanceof BinaryQuantIndex && (sorted || comparator)) {
        throw new TypeError('BinaryQuantIndex does not support ordering or a comparator')
      }
      const request = new AddIndexRequest()

      this.initRequest(request)
      request.setExtractor(this.control('extractor', extractor))
      if (sorted) {
        request.setSorted(sorted)
      }
      if (comparator) {
        request.setComparator(this.control('comparator', comparator))
      }

      return request
    }

    /**
     * Creates a new `RemoveIndexRequest`.
     * @param extractor
     */
    removeIndex (extractor: extractor.ValueExtractor | BinaryQuantIndex): RemoveIndexRequest {
      const request = new RemoveIndexRequest()

      this.initRequest(request)
      request.setExtractor(this.control('extractor', extractor))

      return request
    }

    /**
     * Create a new `ClearRequest`.
     */
    clear (): ClearRequest {
      const request = new ClearRequest()
      this.initRequest(request)

      return request
    }

    /**
     * Creates a new `ContainsEntryRequest`.
     */
    containsEntry (key: K, value: V): ContainsEntryRequest {
      const request = new ContainsEntryRequest()
      this.initRequest(request)
      request.setKey(this.encodeKey(key))
      if (value !== undefined) {
        request.setValue(this._serializer.serialize(value))
      }

      return request
    }

    /**
     * Create a new `ContainsKeyRequest`.
     */
    containsKey (key: K): ContainsKeyRequest {
      const request = new ContainsKeyRequest()
      this.initRequest(request)
      request.setKey(this.encodeKey(key))

      return request
    }

    /**
     * Create a new `ContainsValueRequest`.
     */
    containsValue (value: V): ContainsValueRequest {
      const request = new ContainsValueRequest()
      this.initRequest(request)
      if (value !== undefined) {
        request.setValue(this._serializer.serialize(value))
      }

      return request
    }

    /**
     * Create a new `GetRequest`.
     */
    get (key: K): GetRequest {
      return this.getEncoded(this.encodeKey(key))
    }

    /** @internal Build a read from a validated, captured key. */
    getEncoded (bytes: Buffer): GetRequest {
      const request = new GetRequest()
      this.initRequest(request)
      request.setKey(bytes)

      return request
    }

    /**
     * Create a new `GetAllRequest`.
     */
    getAll (keys: Iterable<K>): GetAllRequest {
      const request = new GetAllRequest()
      this.initRequest(request)
      const encode = batchKeyEncoder(this._serializer, true)
      for (const key of keys) {
        const bytes = encode(key)
        if (bytes) request.addKey(bytes)
      }

      return request
    }

    /**
     * Creates a new `IsEmptyRequest`.
     */
    empty(): IsEmptyRequest {
      const request = new IsEmptyRequest()
      this.initRequest(request)

      return request
    }

    /**
     * Creates a new `EntrySetRequest`.
     */
    entrySet (filter?: filter.Filter, comparator?: any): EntrySetRequest {
      const request = new EntrySetRequest()
      this.initRequest(request)
      if (filter) {
        request.setFilter(this.control('filter', filter, true))
      }
      if (comparator) {
        request.setComparator(this.control('comparator', comparator))
      }

      return request
    }

    /**
     * Creates a new `InvokeRequest`.
     */
    invoke<R> (key: K, processor: processor.EntryProcessor<K, V, R>): InvokeRequest {
      const request = new InvokeRequest()
      this.initRequest(request)
      request.setKey(this.encodeKey(key))
      request.setProcessor(this.control('processor', processor))

      return request
    }

    /**
     * Creates a new `InvokeAllRequest`.
     */
    invokeAll<R = any> (keysOrFilter: Iterable<K> | filter.Filter, processor?: processor.EntryProcessor<K, V, R>): InvokeAllRequest {
      const request = new InvokeAllRequest()
      this.initRequest(request)
      if (isIterableType(keysOrFilter)) {
        const encode = batchKeyEncoder(this._serializer)
        for (const key of keysOrFilter) request.addKeys(encode(key))
      } else {
        request.setFilter(this.control('filter', keysOrFilter))
      }
      request.setProcessor(this.control('processor', processor))
      return request
    }

    /**
     * Creates a new `KeySetRequest`.
     */
    keySet<T> (filter?: filter.Filter): KeySetRequest {
      const request = new KeySetRequest()
      this.initRequest(request)
      if (filter) {
        request.setFilter(this.control('filter', filter, true))
      }
      return request
    }

    /**
     * Creates a new `PutRequest`.
     */
    put (key: K, value: V, ttl?: number): PutRequest {
      const request = new PutRequest()
      this.initRequest(request)
      request.setKey(this.encodeKey(key))
      const bytes = this.encodePutValue(value)
      if (bytes !== undefined) request.setValue(bytes)
      if (ttl) {
        request.setTtl(ttl)
      }

      return request
    }

    /**
     * Creates a new `PutAllRequest`.
     *
     * @param map the entries to insert
     */
    putAll(map: Map<K, V>): PutAllRequest {
      const request = new PutAllRequest()
      this.initRequest(request)
      const encode = batchKeyEncoder(this._serializer)
      const add = (key: Buffer, value: V) => {
        const e = new Entry()
        e.setKey(key)
        const data = this.encodePutValue(value)
        if (data !== undefined) e.setValue(data)
        request.addEntry(e)
      }
      if (this._serializer.format === 'json') {
        // A value's toJSON can mutate the input map or a later key. Bind
        // each value to its original key bytes before encoding any values.
        const targets = Array.from(map, ([key, value]) => [encode(key), value] as const)
        for (const [key, value] of targets) add(key, value)
      } else {
        map.forEach((value, key) => add(encode(key), value))
      }

      return request
    }

    private encodeKey (key: K): Buffer {
      return serializeKey(this._serializer, key)
    }

    /** @internal Encoded views override only the put and putAll value field. */
    protected encodePutValue (value: V): Buffer | undefined {
      return value === undefined ? undefined : this._serializer.serialize(value)
    }

    /**
     * Creates a new `PageRequest`.
     */
    page (cookie: Uint8Array | string): PageRequest {
      const request = new PageRequest()
      this.initRequest(request)
      request.setCookie(cookie)

      return request
    }

    /**
     * Creates a new `PutIfAbsentRequest`.
     */
    putIfAbsent (key: K, value: V, ttl?: number): PutIfAbsentRequest {
      const request = new PutIfAbsentRequest()
      this.initRequest(request)
      request.setKey(this.encodeKey(key))
      if (value !== undefined) {
        request.setValue(this._serializer.serialize(value))
      }
      if (ttl) {
        request.setTtl(ttl)
      }

      return request
    }

    /**
     * Creates a new `IsReadyRequest`.
     */
    ready(): IsReadyRequest {
      const request = new IsReadyRequest()
      this.initRequest(request)

      return request
    }

    /**
     * Creates a new `RemoveRequest`.
     */
    remove (key: K): RemoveRequest {
      const request = new RemoveRequest()
      this.initRequest(request)
      request.setKey(this.encodeKey(key))

      return request
    }

    /**
     * Creates a new `RemoveMappingRequest`.
     */
    removeMapping (key: K, value: V): RemoveMappingRequest {
      const request = new RemoveMappingRequest()
      this.initRequest(request)
      request.setKey(this.encodeKey(key))
      if (value !== undefined) {
        request.setValue(this._serializer.serialize(value))
      }

      return request
    }

    /**
     * Creates a new `ReplaceRequest`.
     */
    replace (key: K, value: V): ReplaceRequest {
      const request = new ReplaceRequest()
      this.initRequest(request)
      request.setKey(this.encodeKey(key))
      if (value !== undefined) {
        request.setValue(this._serializer.serialize(value))
      }

      return request
    }

    /**
     * Creates a new `ReplaceMappingRequest`.
     */
    replaceMapping (key: K, value: V, newValue: V): ReplaceMappingRequest {
      const request = new ReplaceMappingRequest()
      this.initRequest(request)
      request.setKey(this.encodeKey(key))
      if (value !== undefined) {
        request.setPreviousvalue(this._serializer.serialize(value))
      }
      if (newValue !== undefined) {
        request.setNewvalue(this._serializer.serialize(newValue))
      }

      return request
    }

    /**
     * Creates a new `PageRequest`.
     */
    pageRequest (cookie: Uint8Array | string | undefined): PageRequest {
      const request = new PageRequest()
      this.initRequest(request)
      if (cookie) {
        request.setCookie(cookie)
      }

      return request
    }

    /**
     * Creates a new `SizeRequest`.
     */
    size(): SizeRequest {
      const request = new SizeRequest()
      this.initRequest(request)

      return request
    }

    /**
     * Creates a new `TruncateRequest`.
     */
    truncate(): TruncateRequest {
      const request = new TruncateRequest()
      this.initRequest(request)

      return request
    }

    /**
     * Creates a new `MapListenerRequest`.
     */
    mapListenerRequest (isSubscribe: boolean, keyOrFilter: filter.MapEventFilter<K, V> | K | null, isLite?: boolean): MapListenerRequest {
      return this.listenerRequest(this.listenerTarget(keyOrFilter), isSubscribe, isLite)
    }

    /** @internal Snapshot the serialized selector for matching, removal and recovery. */
    listenerTarget (selector: filter.MapEventFilter<K, V> | K | null): ListenerTarget {
      return selector instanceof filter.MapEventFilter
        ? this.eventTarget(selector)
        : { kind: 'key', bytes: selector === null ? this._serializer.serialize(null) : this.encodeKey(selector) }
    }

    /** @internal Encode before entering the listener queue so restore and removal use the same bytes. */
    eventTarget (selector: filter.MapEventFilter<K, V> | EventProjection): ListenerTarget {
      return { kind: 'filter', bytes: this.control('event', selector) }
    }

    /** @internal Each subscribe allocates a fresh ID. Removal carries the original ID. */
    listenerRequest (target: ListenerTarget, subscribe: boolean, lite = false, originalId?: number, priming = false): MapListenerRequest {
      const request = new MapListenerRequest()
      this.initRequest(request)
      request.setUid(this.generateNextRequestId(target.kind))
      request.setSubscribe(subscribe)
      request.setLite(lite)
      request.setPriming(priming)
      if (target.kind === 'filter') {
        request.setType(MapListenerRequest.RequestType.FILTER)
        request.setFilterid(originalId ?? ++this.nextFilterId)
        request.setFilter(target.bytes)
      } else {
        request.setType(MapListenerRequest.RequestType.KEY)
        request.setKey(target.bytes)
      }
      request.setTrigger(new Uint8Array())
      return request
    }

    /**
     * Creates a new `MapListenerRequest` for event subscription.
     */
    mapEventSubscribe (): MapListenerRequest {
      const request = new MapListenerRequest()
      this.initRequest(request)
      request.setUid(this.generateNextRequestId('init'))
      request.setSubscribe(true)
      request.setFormat(this._serializer.format)
      request.setType(MapListenerRequest.RequestType.INIT)

      return request
    }

    /**
     * Creates a new `DestroyRequest`.
     */
    destroy (): DestroyRequest {
      const request = new DestroyRequest()
      this.initRequest(request)

      return request
    }

    /**
     * Creates a new `ValuesRequest`.
     */
    values (filter?: filter.Filter, comparator?: any): ValuesRequest {
      const request = new ValuesRequest()
      this.initRequest(request)
      if (filter) {
        request.setFilter(this.control('filter', filter, true))
      }
      if (comparator) {
        request.setComparator(this.control('comparator', comparator))
      }

      return request
    }

    /**
     * Utility method for generating a request ID.
     */
    private generateNextRequestId (prefix: string): string {
      return prefix + this.uidPrefix + (++this.nextRequestId)
    }

    /**
     * Set initial properties common to all requests.
     */
    private initRequest (request: object) {
      // @ts-ignore
      request.setCache(this.cacheName)
      // @ts-ignore
      request.setScope(this.scope)
      // @ts-ignore
      if (typeof request.setFormat === 'function') {
        // @ts-ignore
        request.setFormat(this._serializer.format)
      }
    }
  }

  /**
   * The `Serializer` interfaces defines the set of methods for serializing
   * and deserializing objects.
   */
  export interface Serializer {

    /**
     * The serializer format.
     */
    readonly format: string;

    /**
     * Serializes the specified object and returns the
     * `Buffer`` containing the serialized data.
     *
     * @param obj  the object to be serialized
     *
     * @returns the `Buffer`` containing the serialized data.
     */
    serialize (obj: any): Buffer;
    serializeKey? (key: unknown): Buffer
    deserializeKey? (bytes: Uint8Array): unknown

    /** Optional wire encoding for typed request fields distinct from application data. */
    serializeControl? (kind: ControlKind, value: unknown, query?: boolean): Buffer;

    /**
     * Deserializes and returns a new Javascript object.
     *
     * @param value The object to be deserialized.
     *
     * @returns The deserialized object.
     */
    deserialize (value: any): any;

    /** Optional aggregate-value decoder, independent of ordinary reads and key identity. */
    deserializeAggregate? (value: Uint8Array): any;

  }

  /**
   * A TypeHandler is responsible for marshalling/unmarshalling Objects to and from JSON.
   * Typically, in JavaScript, this is not necessary, however, in the case of Coherence,
   * it has specific requirements when mapping objects between languages.
   *
   * Specifically, this revolves around `@class` metadata as the <em>first</em> property
   * of a JSON object.  This `@class` metadata is an alias for a type that is known to Coherence.
   * When Coherence serializes a type, it populates the `@class` metadata with the type alias name, which
   * can be used to reconstruct the Java class running in another VM, or in our case reconstruct a similar
   * object in Javascript.  Using 1BigInt` as an example; using a TypeHandler the BigInt can be deserialized
   * to JSON in the required fashion in order to have a BigInteger created in Coherence and vice versa.
   */
  export abstract class TypeHandler {
    protected readonly _type: string

    /**
     * Constructs a new TypeHandler.
     *
     * @param type the type alias for the Java Type managed by Coherence.
     * @protected
     */
    protected constructor(type: any) {
      this._type = type
    }

    /**
     * Returns the type alias.
     */
    get type(): string {
      return this._type
    }

    /**
     * Used during serialization of a graph to determine if the Javascript type
     * is handled by this TypeHandler.
     *
     * @param object the type to verify
     */
    abstract handles(object: any): boolean

    /**
     * Reconstitutes a specific JavaScript object from JSON.
     *
     * @param object the object being deserialized
     */
    abstract revive(object: any): any

    /**
     * Deconstructs a specific JavaScript object to a JSON format
     * that can be used by Coherence to recreate a Java object.
     *
     * @param object being serialized
     */
    abstract replace(object: any): any
  }

  /** Only JSON getAll can coalesce repeated keys. Mutations must have a unique target. */
  function batchKeyEncoder (serializer: Serializer): (key: unknown) => Buffer
  function batchKeyEncoder (serializer: Serializer, read: true): (key: unknown) => Buffer | undefined
  function batchKeyEncoder (serializer: Serializer, read = false) {
    const seen = new Set<string>()
    return (key: unknown) => {
      const bytes = serializeKey(serializer, key)
      const id = bytes.toString('base64')
      if (seen.has(id)) {
        if (read && serializer.format === 'json') return undefined
        throw new TypeError('Duplicate ' + serializer.format.toUpperCase() + ' wire key')
      }
      seen.add(id)
      return bytes
    }
  }

  /**
   * A Serializer implementation supporting `JSON` as payload format.
   */
  export class JSONSerializer
    implements Serializer {
    protected static _handlers: Map<string, TypeHandler> = new Map<string, TypeHandler>()
    protected static JSON_SERIALIZER_PREFIX: number = 21
    readonly _format: string = 'json'

    constructor() {
      JSONSerializer.addTypeHandler(new DecimalHandler())
      JSONSerializer.addTypeHandler(new BigIntHandler())
    }

    /**
     * @inheritDoc
     */
    get format (): string {
      return this._format
    }

    /**
     * @inheritDoc
     */
    public serialize (obj: any): Buffer {
      return this.encode(obj, this._replace)
    }

    /** @internal Validate embedded keys too, even in a nested filter or processor. */
    serializeControl (kind: ControlKind, control: unknown, query = false): Buffer {
      const targets = kind === 'processor' ? new JsonBulkTargets(this, control) : undefined
      const serializer = this
      const bytes = this.encode(control, function (this: object, name, value) {
        // InKeySetFilter.toJSON has already converted the Set to an array.
        const type = value?.['@class']
        if (type === 'filter.InKeySetFilter' || type === 'util.filter.InKeySetFilter') {
          const encode = batchKeyEncoder(serializer)
          for (const key of value.keys) encode(key)
        }
        const replaced = serializer._replace(name, value)
        targets?.observe(this, name, replaced)
        return replaced
      })
      const maps = validateJsonControl(kind, bytes, query)
      targets?.verify(bytes, maps)
      return bytes
    }

    /** @internal Check descriptors before stringify can omit fields or invoke getters. */
    serializeKey (key: unknown): Buffer {
      if (key == null) throw new TypeError('Missing key')
      let handled = false
      validateJsonKey(key, object => {
        if (object instanceof Decimal && !object.isFinite()) throw new TypeError('Non-finite JSON decimal key')
        for (const handler of JSONSerializer.typeHandlers.values()) {
          if (handler.handles(object)) {
            handled = true
            return true
          }
        }
        return false
      })
      const bytes = this.encode(key, (name, value) => {
        checkNumber(value)
        return this._replace(name, value)
      })
      if (handled && !isDeepStrictEqual(this.deserializeKey(bytes), key)) {
        throw new TypeError('JSON key handler does not round-trip the original key')
      }
      return bytes
    }

    private encode (obj: any, replace: (key: string, value: any) => any): Buffer {
      const headerBuf = Buffer.alloc(1);
      headerBuf.writeInt8(JSONSerializer.JSON_SERIALIZER_PREFIX)

      let toSerialize = obj;
      // Ugly, but we have to check if the top-level object is handled by any of the TypeHandlers.
      // For example, if serializing a single BigNumber, by the time the replacer function has been
      // called, the value has already been stringified and thus lost the type information.
      for (const handler of JSONSerializer.typeHandlers.values()) {
        if (handler.handles(toSerialize)) {
          toSerialize = handler.replace(toSerialize)
        }
      }

      const valBuf = Buffer.from(JSON.stringify(toSerialize, replace));

      return Buffer.concat([headerBuf, valBuf], headerBuf.length + valBuf.length);
    }

    /**
     * @inheritDoc
     */
    public deserialize (value: any): any {
      return this.decode(value, this._revive)
    }

    /** @internal Preserve bare integer result tokens without changing ordinary value reads. */
    deserializeAggregate (bytes: Uint8Array): unknown {
      return this.decode(bytes, (name, value, context?: { source?: string }) => {
        if (typeof value === 'number' && !Number.isSafeInteger(value) &&
            context?.source && /^-?\d+$/.test(context.source)) return BigInt(context.source)
        return this._revive(name, value)
      })
    }

    /** @internal Keep value and control decoding independent of key fidelity. */
    deserializeKey (bytes: Uint8Array): unknown {
      return this.decode(bytes, (name, value, context?: { source?: string }) =>
        typeof value === 'number' ? reviveKeyNumber(value, context?.source) : this._revive(name, value))
    }

    private decode (value: Uint8Array, revive: (key: string, value: any) => any): any {
      if (value && value.length > 0) {
        let buf = Buffer.from(value)
        if (buf.length > 0) {
          if (buf.readInt8(0) == JSONSerializer.JSON_SERIALIZER_PREFIX) {
            buf = buf.subarray(1)
          }
          return JSON.parse(buf.toString(), revive)
        }
      }
      return null
    }

    /**
     * Return the `Map` of known {@link TypeHandler}s.
     */
    static get typeHandlers (): Map<string, TypeHandler> {
      return JSONSerializer._handlers
    }

    /**
     * Adds or replaces a TypeHandler based on the result of `TypeHandler.type`.
     *
     * @param handler the {@link TypeHandler} to add/replace
     */
    static addTypeHandler(handler: TypeHandler): void {
      ensureNotNull(handler, "a handler must be specified")
      JSONSerializer._handlers.set(handler.type, handler)
    }

    /**
     * Passed as the <em>reviver</em> argument to JSON.parse().
     * This is responsible for reconstituting Objects based on the
     * <em>@class</em> metadata sent from Coherence.
     *
     * @param key the key of the value being revived
     * @param value the value associated with the key
     * @protected
     */
    protected _revive(key: String, value: any): any {
      if (value && value.hasOwnProperty("@class")) {
        let type: string = value["@class"]
        let handler: TypeHandler | undefined = JSONSerializer.typeHandlers.get(type)
        if (handler) {
          return handler.revive(value)
        }
        return value
      }
      return value
    }

    /**
     * Passed as the <em>replacer</em> argument to JSON.stringify().
     * This is responsible for converting Objects to a format that will
     * be understood by Java/Coherence.
     *
     * @param key the key being of the value being replaced
     * @param value the value associated with the key
     * @protected
     */
    protected _replace(key: any, value: any): any {
      if (!value || typeof value !== 'object') return value
      const fields = Object.entries(value)
      let result = value
      for (const [name, v] of fields) {
        for (const handler of JSONSerializer.typeHandlers.values()) {
          if (!handler.handles(v)) continue
          // Keys and filters may be frozen or reused in later requests.
          if (result === value) result = Array.isArray(value) ? value.slice() : Object.fromEntries(fields)
          result[name] = handler.replace(v)
        }
      }
      return result
    }
  }

  /**
   * Base {@link util.TypeHandler} for the supported large numeric types
   * that map to Java's BigInteger and BigDecimal.
   */
  abstract class BaseNumericHandler extends TypeHandler {
    protected constructor (type: any) {
      super(type)
    }

    replace(object: any): any {
      return {
        "@class": this.type,
        "value": object.toString()
      }
    }
  }

  /**
   * {@link util.TypeHandler} implementation for Decimal types (decimal.js)
   */
  class DecimalHandler extends BaseNumericHandler {
    constructor() {
      super("math.BigDec");
    }

    handles(object: any): boolean {
      return object instanceof Decimal
    }

    revive(object: any): any {
      let value = object["value"]
      return new Decimal(value)
    }
  }

  /**
   * {@link util.TypeHandler} implementation for BigInt types.
   */
  class BigIntHandler extends BaseNumericHandler {
    constructor() {
      super("math.BigInt");
    }

    handles(object: any): boolean {
      return typeof object === 'bigint'
    }

    revive(object: any): any {
      let value = object["value"]
      return BigInt(value)
    }
  }

  /**
   * A singleton object that holds the collection of
   * available {@link Serializer}s.
   * @hidden
   */
  export class SerializerRegistry {
    static readonly singleton = new SerializerRegistry()

    /**
     * Mapping between ID and Serializer implementation.
     */
    protected serializers = new Map<string, Serializer>()

    private constructor () {
      const jsonSerializer = new JSONSerializer()
      this.serializers.set(jsonSerializer.format, jsonSerializer)
    }

    /**
     * A factory method for obtaining the singleton instance.
     *
     * @returns The singleton SerializerRegistry instance.
     */
    public static instance (): SerializerRegistry {
      return SerializerRegistry.singleton
    }

    /**
     * Returns the Serializer for the specified format.
     *
     * @param format  the required serialization format.
     *
     * @returns The Serializer that is capable of Serializing
     *          objects in the specified format.
     */
    public serializer (format: string): Serializer {
      const serializer = SerializerRegistry.instance().serializers.get(format)
      if (!serializer) {
        throw new Error('No serializer registered for format: ' + format)
      }

      return serializer
    }
  }


  /**
   * Ensure the property is not `null` or `undefined` and if so, will throw a new
   * {@link Error} with the provided message as the cause.
   *
   * @param property  the property to test
   * @param message   the message to use when throwing an error
   * @ignore
   */
  export function ensureNotNull (property: any | undefined | null, message: string) {
    if (!property) {
      throw new Error(message)
    }
  }

  /**
   * Ensure the property is not a zero-length string and if so, will throw a new
   * {@link Error} with the provided message as the cause.
   *
   * @param property  the property to test
   * @param message   the message to use when throwing an error
   * @ignore
   */
  export function ensureNonEmptyString (property: string | null | undefined, message: string) {
    if (!property || property.trim().length == 0) {
      throw new Error(message)
    }
  }

  // noinspection JSUnusedGlobalSymbols
  /**
   * Ensure the provided array is not empty and if it is, throw a new {@link Error} with the provided
   * message as the cause.
   *
   * @param arr      the array to test
   * @param message  the message to use when throwing an error.
   * @ignore
   */
  export function ensureNotEmpty (arr: any[] | undefined | null, message: string) {
    if (arr == null || arr.length == 0) {
      throw new Error(message)
    }
  }

  /**
   * Utility function for checking if an object is an Iterable.
   *
   * @param arg  the object to test
   * @ignore
   */
  export function isIterableType<T> (arg: any): arg is Iterable<T> {
    return arg && typeof arg[Symbol.iterator] === 'function'
  }
}
