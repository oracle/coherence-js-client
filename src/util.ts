/*
 * Copyright (c) 2022, 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { ClientReadableStream } from '@grpc/grpc-js'
import { BytesValue } from 'google-protobuf/google/protobuf/wrappers_pb'
import { aggregator } from './aggregators'
import { event } from './events'
import { extractor } from './extractors'
import { filter } from './filters'
import { deserializeKey, serializeKey } from './key-identity'
import { BinaryQuantIndex } from './vectors'
import {
  AddIndexRequest,
  AggregateRequest,
  ClearRequest,
  ContainsEntryRequest,
  ContainsKeyRequest,
  ContainsValueRequest,
  DestroyRequest, Entry,
  EntryResult,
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
import type { ControlKind } from './pof-controls'
import { processor } from './processors'
import Decimal from "decimal.js";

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
      const existing = bucket.find(entry => entry[0] === key)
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
      return bucket.find(entry => entry[0] === key) !== undefined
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
      const existing = bucket.find(entry => entry[0] === key)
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
      const existing = bucket.find(entry => entry[0] === key)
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
     * @param sizeOrIndex  initial bucket count or an index preserving server order or POF key identity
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

  /**
   * A PagedSet provides the ability to page through the contents of a
   * cache a `page` at a time vs obtaining the entire result set.
   *
   * @typeParam K  the key type
   * @typeParam V  the value type
   * @typeParam T  depending on the implementation, `T` may be equivalent to `K`, `V`, or `MapEntry<K, V>`
   */
  abstract class PagedSet<K, V, T>
    implements RemoteSet<T> {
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
    [Symbol.asyncIterator] () {
      return new PageAdvancer(new KeySetHelper(this.namedCache))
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
    [Symbol.asyncIterator] () {
      return new PageAdvancer(new EntrySetHelper(this.namedCache))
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
    [Symbol.asyncIterator] () {
      return new PageAdvancer(new ValueSetHelper(this.namedCache))
    }
  }

  /**
   * Helper for streaming cache entries.
   */
  class EntrySetHelper<K, V>
    implements IStreamedDataHelper<EntryResult, MapEntry<K, V>> {
    private namedCache: NamedCacheClient<K, V>

    /**
     * Constructs a new EntrySetHelper.
     *
     * @param namedCache  the backing {@link NamedCache}
     */
    constructor (namedCache: NamedCacheClient<K, V>) {
      this.namedCache = namedCache
    }

    /**
     * @inheritDoc
     */
    extractCookie (e: EntryResult): Cookie {
      return e.getCookie()
    }

    /**
     * @inheritDoc
     */
    handleEntry (e: EntryResult): MapEntry<K, V> {
      const serializer = this.namedCache.getRequestFactory().serializer
      const entry = new NamedCacheEntry<K, V>(e.getKey_asU8(), e.getValue_asU8(), serializer)
      // Validate paged keys before yielding an entry. Values stay lazy.
      if (serializer.format === 'pof') void entry.key
      return entry
    }

    /**
     * @inheritDoc
     */
    loadNextPage (cookie: Cookie): ClientReadableStream<EntryResult> {
      return this.namedCache.nextEntrySetPage(cookie)
    }
  }

  /**
   * Helper for streaming cache values.
   */
  class ValueSetHelper<K, V>
    implements IStreamedDataHelper<EntryResult, V> {
    private namedCache: NamedCacheClient<K, V>

    /**
     * Constructs a new ValueSetHelper.
     *
     * @param namedCache  the backing {@link NamedCache}
     */
    constructor (namedCache: NamedCacheClient<K, V>) {
      this.namedCache = namedCache
    }

    /**
     * @inheritDoc
     */
    extractCookie (e: EntryResult): Cookie {
      return e.getCookie()
    }

    /**
     * @inheritDoc
     */
    handleEntry (e: EntryResult): V {
      return this.namedCache.getRequestFactory().serializer.deserialize(e.getValue_asU8())
    }

    /**
     * @inheritDoc
     */
    loadNextPage (cookie: Cookie): ClientReadableStream<EntryResult> {
      return this.namedCache.nextEntrySetPage(cookie)
    }
  }

  /**
   * Helper for streaming cache keys.
   */
  class KeySetHelper<K, V>
    implements IStreamedDataHelper<BytesValue, K> {
    private namedCache: NamedCacheClient<K, V>

    /**
     * Constructs a new KeySetHelper.
     *
     * @param namedCache  the backing {@link NamedCache}
     */
    constructor (namedCache: NamedCacheClient<K, V>) {
      this.namedCache = namedCache
    }

    /**
     * @inheritDoc
     */
    extractCookie (e: BytesValue): Cookie {
      return e.getValue()
    }

    /**
     * @inheritDoc
     */
    handleEntry (e: BytesValue): K {
      return deserializeKey(this.namedCache.getRequestFactory().serializer, e.getValue_asU8())
    }

    /**
     * @inheritDoc
     */
    loadNextPage (cookie: Cookie): ClientReadableStream<EntryResult> {
      // @ts-ignore
      return this.namedCache.nextKeySetPage(cookie)
    }
  }

  /**
   * PageAdvancer is responsible for loading pages of entries on demand.
   *
   * @typeParam K  the cache key type
   * @typeParam V  the cache value type
   * @typeParam R  the raw key/value type
   * @typeParam T  the type after R has been deserialized
   */
  class PageAdvancer<K, V, R, T> {

    /**
     * Flag indicating all entries have been processed.
     */
    private exhausted: boolean

    /**
     * Raw entries from the proxy.
     */
    private data: R[]

    /**
     * Opaque cookie for page boundaries.
     */
    private cookie: Cookie

    /**
     * Helper responsible for loading data.
     */
    private helper: IStreamedDataHelper<R, T>

    /**
     * Constructs a new `PageAdvancer`.
     *
     * @param helper  the {@link IStreamedDataHelper} responsible for loading data from the cache
     */
    constructor (helper: IStreamedDataHelper<R, T>) {
      this.exhausted = false
      this.helper = helper
      this.data = []
    }

    /**
     * Return the next entry in the page, loading additional entries as needed.
     *
     * @return a `Promise` returning an object with a `value` field containing the cache value.
     *         The return value may also include a flag, `done`, which signals no further entries to process
     */
    async next (): Promise<{ done?: boolean, value?: T }> {
      const self = this
      if (self.data.length == 0) {
        if (!self.exhausted) {
          self.data = await self.loadNextPage()
          return self.next()
        } else {
          return Promise.resolve({done: true})
        }
      } else {
        return Promise.resolve({value: self.helper.handleEntry(self.data.shift())})
      }
    }

    /**
     * Loads the next page of data.
     *
     * @return the next page of entries from the cache
     */
    private loadNextPage (): Promise<R[]> {
      const self = this

      let firstEntry = true
      const data: R[] = []

      return new Promise((resolve, reject) => {
        const call = self.helper.loadNextPage(self.cookie)

        call.on(event.RequestStateEvent.DATA, function (r: R) {
          if (firstEntry) {
            firstEntry = false
            self.cookie = self.helper.extractCookie(r)
          } else {
            // delete entry.cookie;
            data.push(r)
          }
        })

        call.on(event.RequestStateEvent.COMPLETE, function () {
          self.exhausted = (self.cookie == null || self.cookie.length == 0)
          resolve(data)
        })

        call.on(event.RequestStateEvent.ERROR, function (err) {
          console.log('Error: ' + err)
          reject(err)
        })
      })
    }
  }

  /**
   * Streaming data helper; allows loading of cache entries in pages.
   */
  interface IStreamedDataHelper<R, T> {

    /**
     * Extract the cookie, if any, from the provided raw value.
     *
     * @param raw  the raw value from which to extract the cookie from
     *
     * @return the extracted cookie, if any
     */
    extractCookie (raw: R): Cookie;

    /**
     * Performs the steps necessary to provide a readable value from the raw bytes.
     *
     * @param raw  the raw bytes of the value
     *
     * @return the re-constructed value from the raw bytes
     */
    handleEntry (raw: R | undefined): T;

    /**
     * Loads the next page of cache entries.
     *
     * @param req
     *
     * @return a {@link ClientReadableStream} to stream the next page of cache entries
     */
    loadNextPage (req: Cookie): ClientReadableStream<R>;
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

  /**
   * Type alias for page cookies.
   * @internal
   */
  type Cookie = Uint8Array | string | undefined;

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
      if (!query && value instanceof filter.KeyAssociatedFilter) {
        throw new TypeError('KeyAssociatedFilter is query-only')
      }
      return this._serializer.serializeControl
        ? this._serializer.serializeControl(kind, value)
        : this._serializer.serialize(value)
    }

    /**
     * Creates an aggregation request.
     * This can either be called with a single argument like `aggregate(EntryAggregator)` or like
     * `aggregate(Iterable<K> | Filter<V>, Aggregator)`
     */
    aggregate<R = any> (kfa: Iterable<K> | filter.Filter | aggregator.EntryAggregator<K, V, R>, agent?: aggregator.EntryAggregator<K, V, R>): AggregateRequest {
      const request = new AggregateRequest()
      this.initRequest(request)
      if (agent) {
        // Two args invocation
        request.setAggregator(this.control('aggregator', agent))
        const recording = this._serializer.format === 'pof' && agent instanceof aggregator.QueryRecorder
        if (kfa instanceof filter.Filter) {
          request.setFilter(this.control(recording ? 'recordFilter' : 'filter', kfa))
        } else {
          if (recording) throw new TypeError('POF QueryRecorder does not support explicit keys')
          const encode = this.batchKeyEncoder()
          for (const key of (kfa as Iterable<K>)) request.addKeys(encode(key))
        }
      } else {
        // One arg invocation
        request.setAggregator(this.control('aggregator', kfa))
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
      const encode = this.batchKeyEncoder()
      for (const key of keys) request.addKey(encode(key))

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
        const encode = this.batchKeyEncoder()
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
      const encode = this.batchKeyEncoder()
      map.forEach((value, key) => {
        const e = new Entry()
        e.setKey(encode(key))
        const data = this.encodePutValue(value)
        if (data !== undefined) e.setValue(data)
        request.addEntry(e)
      })

      return request
    }

    private encodeKey (key: K): Buffer {
      return serializeKey(this._serializer, key)
    }

    private batchKeyEncoder (): (key: K) => Buffer {
      const seen = this._serializer.format === 'pof' ? new Set<string>() : undefined
      return key => {
        const bytes = this.encodeKey(key)
        if (seen) {
          const id = bytes.toString('base64')
          if (seen.has(id)) throw new TypeError('Duplicate POF wire key')
          seen.add(id)
        }
        return bytes
      }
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
        ? { kind: 'filter', bytes: this.control('event', selector) }
        : { kind: 'key', bytes: selector === null ? this._serializer.serialize(null) : this.encodeKey(selector) }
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

    /** Optional wire encoding for typed request fields distinct from application data. */
    serializeControl? (kind: ControlKind, value: unknown): Buffer;

    /**
     * Deserializes and returns a new Javascript object.
     *
     * @param value The object to be deserialized.
     *
     * @returns The deserialized object.
     */
    deserialize (value: any): any;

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

      const valBuf = Buffer.from(JSON.stringify(toSerialize, this._replace));

      return Buffer.concat([headerBuf, valBuf], headerBuf.length + valBuf.length);
    }

    /**
     * @inheritDoc
     */
    public deserialize (value: any): any {
      if (value && value.length > 0) {
        let buf = Buffer.from(value)
        if (buf.length > 0) {
          if (buf.readInt8(0) == JSONSerializer.JSON_SERIALIZER_PREFIX) {
            buf = buf.subarray(1)
          }
          return JSON.parse(buf.toString(), this._revive)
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
