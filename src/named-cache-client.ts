/*
 * Copyright (c) 2020, 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { hasReducer, numericResultPlan, pofAggregatePlan } from './aggregate-result'
import { processorResultPlan, type ProcessorResultPlan, validateProcessorJson, validateProcessorPof } from './processor-result'

import {CallOptions, ClientReadableStream, Deadline, Metadata, ServiceError} from '@grpc/grpc-js'
import { addAbortListener, EventEmitter } from 'events'
import { BytesValue } from 'google-protobuf/google/protobuf/wrappers_pb'
import { aggregator, SimilaritySearch } from './aggregators'
import { defineAggregation, type ContinuousAggregation } from './continuous-aggregation'
import { type BinaryQuantIndex, QueryResult } from './vectors'

import { event, InvalidationListener } from './events'
import { extractor } from './extractors'
import { filter, Filters } from './filters'

import {
  Entry,
  EntryResult,
  EntrySetRequest, KeySetRequest, ValuesRequest,
  GetRequest,
  OptionalValue,
} from './grpc/messages_pb'
import { CacheClient } from './v1/cache-client'
import { NamedCacheServiceClient } from './grpc/services_grpc_pb'
import { deserializeKey, KeyIdentity, KeySpace } from './key-identity'
import type { NearValue } from './near-store'
import { NearCache, NearCacheGroup, NearCacheOptions, openNear } from './near-cache'
import { EncodedPofMap, PofFrame } from './pof-frame'
import { PofContext } from './pof-context'
import { WireKeyMap } from './wire-key-map'
import { jsonAggregatePlan, jsonAggregateResult } from './json-aggregate-result'
import { processor, Processors } from './processors'
import { Bundler, ReadBundleOptions, ReadBundler } from './read-bundler'
import { pager, QueryPager } from './query-pager'
import { querySelection, QuerySelection, takeQueryKey } from './query-selection'
import { queryIterator, QueryIterator, readQuery } from './query-stream'
import { Session } from './session'
import { util } from './util'
import {
  openExtractedView, openWritableView, WritableView,
  ContinuousKeySet, ContinuousQueryCache, openKeyView, openProjectedView, openView, ProjectedView, ViewOptions, ViewProjection
} from './continuous-query-cache'
import { ViewGeneration, type ViewMode } from './view-generation'
import { LiveView } from './live-view'
import EntryAggregator = aggregator.EntryAggregator
import MapEventsManager = event.MapEventsManager
import MapLifecycleEvent = event.MapLifecycleEvent
import RequestStateEvent = event.RequestStateEvent
import ValueExtractor = extractor.ValueExtractor
import Filter = filter.Filter
import EntryProcessor = processor.EntryProcessor
import Comparator = util.Comparator
import EntrySet = util.EntrySet
import isIterableType = util.isIterableType
import KeySet = util.KeySet
import LocalSet = util.LocalSet
import NamedCacheEntry = util.NamedCacheEntry
import RemoteSet = util.RemoteSet
import RequestFactory = util.RequestFactory
import Serializer = util.Serializer
import ValueSet = util.ValueSet

/** Per-query options for streaming entries or values. */
export interface QueryStreamOptions {
  /** Cancel a pending read or stop a paused iterator. */
  readonly signal?: AbortSignal
  /** Server-side ordering. Keys are always returned in server order. */
  readonly comparator?: Comparator
}

/** @internal */
export type ViewEntry<K, V> = MapEntry<K, V> & { identity: KeyIdentity, valueBytes: Uint8Array }

async function collectQuery<T> (rows: AsyncIterable<T>, set: LocalSet<T>): Promise<LocalSet<T>> {
  for await (const row of rows) set.add(row)
  return set
}

class FrameRequests<K> extends RequestFactory<K, PofFrame> {
  protected override encodePutValue (value: PofFrame): Buffer {
    if (!(value instanceof PofFrame)) throw new TypeError('Expected a PofFrame')
    return PofFrame.prototype.toBuffer.call(value)
  }
}

function checkSearchResults (rows: unknown, limit: number): void {
  if (!Array.isArray(rows) || rows.length > limit || !rows.every(row => row instanceof QueryResult)) {
    throw new TypeError('Invalid POF similarity search results')
  }
}

type ListenerSelector<K> = K | Filter | null

/**
 * A Map-based data-structure that manages entries across one or more processes.
 * Entries are typically managed in memory, and are often comprised of data
 * that is also stored persistently, on disk.
 *
 * @typeParam K  the type of the map entry keys
 * @typeParam V  the type of the map entry values
 *
 */
export interface NamedMap<K, V> {

  /** Combine concurrent single-key reads. No value is retained after delivery. */
  readBundler (options: ReadBundleOptions): ReadBundler<K, V>

  /** Open an independent near reader. Present-key subscriptions are acquired on demand. */
  near (options?: NearCacheOptions): Promise<NearCache<K, V>>

  /**
   * Create a read-only local view of entries matching a stateless predicate.
   * Resolves after listener acknowledgement, initial load and reconciliation.
   * Close the view when it is no longer needed.
   */
  view (predicate: Filter, options?: ViewOptions): Promise<ContinuousQueryCache<K, V>>

  /** Maintain only matching keys using lite membership events and filtered key queries. */
  keyView (predicate: Filter, options?: ViewOptions): Promise<ContinuousKeySet<K>>

  /**
   * Filter original entries on the server and retain locally projected values.
   * The callback must be synchronous, deterministic and return null or a result
   * that round-trips through the session serializer.
   */
  projectedView<R> (predicate: Filter, project: ViewProjection<V, R>, options?: ViewOptions): Promise<ProjectedView<K, R>>

  /** Retain only property values extracted by the server. */
  extractedView<R> (predicate: Filter, property: ValueExtractor, options?: ViewOptions): Promise<ProjectedView<K, R>>

  /** Allow atomic server-guarded writes through a key-only predicate. */
  writableView (predicate: Filter, options?: ViewOptions): Promise<WritableView<K, V>>

  /** Access already framed values on this POF map. Throws for other formats. */
  encoded (): EncodedPofMap<K>

  /**
   * Signifies the number of key-value mappings in this map.
   *
   * @return the number of key-value mappings in this map
   */
  readonly size: Promise<number>

  /**
   * `true` if this cache is active.
   */
  readonly active: boolean

  /**
   * `true` if this cache has been released
   */
  readonly released: boolean

  /**
   * `true` if this map contains no key-value mappings.
   */
  readonly empty: Promise<boolean>

  /**
   * The name of this `NamedMap`.
   */
  readonly name: string

  /**
   * Signifies if this `NamedMap` has been destroyed.
   */
  readonly destroyed: boolean

  /**
   * Returns whether this `NamedMap` is ready to be used.
   * </p>
   * An example of when this method would return `false` would
   * be where a partitioned cache service that owns this cache has no
   * storage-enabled members.
   */
  readonly ready: Promise<boolean>

  /**
   * Release and destroy this cache.
   * <p>
   * Warning: This method is used to completely destroy the specified cache
   * across the cluster. All references in the entire cluster to this cache
   * will be invalidated, the cached data will be cleared, and all resources
   * will be released.
   */
  destroy (): Promise<void>

  /**
   * Get all the specified keys, if they are in the map. For each key that is in the map,
   * that key and its corresponding value will be placed in the map that is returned by
   * this method. The absence of a key in the returned map indicates that it was not in the cache,
   * which may imply (for caches that can load behind the scenes) that the requested data
   * could not be loaded. JSON requests coalesce repeated wire keys. Lookups in the
   * returned map use the serialized key, including the order of object fields.
   *
   * @param keys  an Iterable of keys that may be in this map
   *
   * @returns a `Promise`resolving to a Map of keys to values for the specified keys
   *          passed in `keys`
   */
  getAll (keys: Iterable<K>): Promise<Map<K, V>>

  /**
   * Clears all the mappings in the 'NamedMap'.
   *
   * @return a `Promise` which resolves once the operation is complete
   */
  clear (): Promise<void>

  /**
   * Returns `true` if the specified key is mapped a value within the cache.
   *
   * @param key  the key whose presence in this cache is to be tested
   *
   * @return a `Promise` resolving to `true` if the key is mapped
   *         to a value, or `false` if it does not
   */
  has (key: K): Promise<boolean>

  /**
   * Returns `true` if the specified key is mapped to the specified value within the cache.
   *
   * @param key   the key
   * @param value the value
   *
   * @return a `Promise` resolving to `true` if the key is mapped
   *         to the specified value, or `false` if it does not
   */
  hasEntry (key: K, value: V): Promise<boolean>

  /**
   * Returns `true` if the specified value is mapped to some key.
   *
   * @param value  the value expected to be associated with some key
   *
   * @return a `Promise` resolving to `true` if a mapping exists,
   *         or `false` if it does not
   *
   */
  hasValue (value: V): Promise<boolean>

  /**
   * Returns the value to which this cache maps the specified key.
   *
   * @param key  the key whose associated value is to be returned
   *
   * @returns a `Promise` resolving the value to which the specified key is mapped,
   *          or `null` if this map contains no mapping for the key
   */
  get (key: K): Promise<V | null>

  /**
   * Returns the value to which the specified key is mapped, or the specified `defaultValue`
   * if this map contains no mapping for the key.
   *
   * @return the value to which the specified key is mapped, or the specified `defaultValue`
   *         if this map contains no mapping for the key
   */
  getOrDefault (key: K, defaultValue: V): Promise<V | null>

  /**
   * Associates the specified value with the specified key in this map. If the
   * map previously contained a mapping for this key, the old value is replaced.
   *
   * @param key    the key with which the specified value is to be associated
   * @param value  the value to be associated with the specified key
   *
   * @return a `Promise` resolving to the previous value associated with specified key,
   *         or `null` if there was no mapping for key. A `null` return can also indicate that the map
   *         previously associated `null` with the specified key, if the implementation supports `null` values
   */
  set (key: K, value: V): Promise<V | null>

  /**
   * Copies all mappings from the specified map to this map. Duplicate serialized
   * keys reject the entire request before dispatch.
   *
   * @param map the map to copy from
   */
  setAll(map: Map<K, V>): Promise<void>

  /**
   * If the specified key is not already associated with a value (or is mapped to `null`) associates
   * it with the given value and returns `null`, else returns the current value.
   *
   * @param key    the key with which the specified value is to be associated
   * @param value  the value to be associated with the specified key
   *
   * @return a `Promise` resolving to the previous value associated with the specified key, or
   *         `null` if there was no mapping for the key. (A `null` return can also indicate that the map previously
   *         associated `null` with the key, if the implementation supports `null` values.)
   */
  setIfAbsent (key: K, value: V): Promise<V | null>

  /**
   * Removes the mapping for a key from this map if it is present.
   *
   * @param key  key whose mapping is to be removed from the map
   *
   * @return a `Promise`resolving to the previous value associated with key,
   *         or null if there was no mapping for key
   */
  delete (key: K): Promise<V | null>

  /**
   * Removes the entry for the specified key only if it is currently mapped to the specified value.
   *
   * @param key    key with which the specified value is associated
   * @param value  expected to be associated with the specified key
   *
   * @return a `Promise`resolving to `true` if the value was removed
   */
  removeMapping (key: K, value: V): Promise<boolean>

  /**
   * Replaces the entry for the specified key only if it is currently mapped to some value.
   *
   * @param key    key with which the specified value is associated
   * @param value  value to be associated with the specified key
   *
   * @return a `Promise` resolving to the previous value associated with the specified key,
   *         or `null` if there was no mapping for the key. (A `null` return can also indicate that the map
   *         previously associated `null` with the key, if the implementation supports `null` values.)
   */
  replace (key: K, value: V): Promise<V | null>

  /**
   * Replaces the entry for the specified key only if currently mapped to the specified value.
   *
   * @param key       key whose associated value is to be removed
   * @param oldValue  value expected to be associated with the specified key
   * @param newValue  value to be associated with the specified key
   *
   * @return a `Promise` resolving to `true` if the value was replaced
   */
  replaceMapping (key: K, oldValue: V, newValue: V): Promise<boolean>

  /**
   * Truncates the cache.  Unlike {@link clear}, this function does not generate
   * an event for each removed entry.
   *
   * @return a `Promise` which resolves once the operation is complete
   */
  truncate (): Promise<void>

  /**
   * Perform the given action for each entry selected by the specified key set
   * until all entries have been processed or the action raises an error.
   * <p>
   * Errors raised by the action are relayed to the caller.
   * <p>
   * The implementation processes each entry on the client and should only be
   * used for read-only client-side operations (such as adding map entries to
   * a UI widget, for example).
   * <p>
   * Any entry mutation caused by the specified action will not be propagated
   * to the server when this method is called on a distributed map, so it
   * should be avoided. The mutating operations on a subset of entries
   * should be implemented using {@link invokeAll}.
   *
   *
   * @param action   the action to be performed for each entry
   * @param thisArg  optional argument to be used as this when invoking the action
   */
  forEach (action: (value: V, key: K, map: NamedMap<K, V>) => void, thisArg?: any): Promise<void>

  /**
   * Perform the given action for each entry selected by the specified key set
   * until all entries have been processed or the action raises an error.
   * <p>
   * Errors raised by the action are relayed to the caller.
   * <p>
   * The implementation processes each entry on the client and should only be
   * used for read-only client-side operations (such as adding map entries to
   * a UI widget, for example).
   * <p>
   * Any entry mutation caused by the specified action will not be propagated
   * to the server when this method is called on a distributed map, so it
   * should be avoided. The mutating operations on a subset of entries
   * should be implemented using {@link invokeAll}.
   *
   * @param action   the action to be performed for each entry
   * @param keys     the keys to process these keys are not required to
   *                 exist within the Map
   * @param thisArg  optional argument to be used as this when invoking the action
   */
  forEach (action: (value: V, key: K, map: NamedMap<K, V>) => void, keys: Iterable<K>, thisArg?: any): Promise<void>

  /**
   * Perform the given action for each entry selected by the specified key set
   * until all entries have been processed or the action raises an error.
   * <p>
   * Errors raised by the action are relayed to the caller.
   * <p>
   * The implementation processes each entry on the client and should only be
   * used for read-only client-side operations (such as adding map entries to
   * a UI widget, for example).
   * <p>
   * Any entry mutation caused by the specified action will not be propagated
   * to the server when this method is called on a distributed map, so it
   * should be avoided. The mutating operations on a subset of entries
   * should be implemented using {@link invokeAll}.
   *
   * @param action   the action to be performed for each entry
   * @param filter   the filter criteria to apply to the entries
   * @param thisArg  optional argument to be used as this when invoking the action
   */
  forEach (action: (value: V, key: K, map: NamedMap<K, V>) => void, filter: Filter, thisArg?: any): Promise<void>

  /**
   * Perform an aggregating operation against the entries specified by the passed keys.
   * An empty iterable aggregates no entries and retains the aggregator's empty-input result.
   *
   * @typeParam R  the type of value returned by the {@link processor.EntryProcessor}
   *
   * @param keys        the Iterable of keys that specify the entries within this Map to aggregate across
   * @param aggregator  the {@link aggregator.EntryAggregator} that is used to aggregate across the specified entries
   *                    of this Map
   */
  aggregate (keys: Iterable<K>, aggregator: SimilaritySearch): Promise<QueryResult<K, V>[]>
  aggregate<R> (keys: Iterable<K>, aggregator: aggregator.ExactAggregator<R>): Promise<R>
  aggregate<R> (keys: Iterable<K>, aggregator: EntryAggregator<K, V, R>): Promise<R>

  /**
   * Perform an aggregating operation against the set of entries that are selected by the given {@link filter.Filter}.
   *
   * @typeParam R  the type of value returned by the {@link processor.EntryProcessor}
   *
   * @param filter      the {@link filter.Filter} that is used to select entries within this Map to aggregate across
   * @param aggregator  the {@link aggregator.EntryAggregator} that is used to aggregate across the specified entries
   *                    of this Map
   */
  aggregate (filter: Filter, aggregator: SimilaritySearch): Promise<QueryResult<K, V>[]>
  aggregate<R> (filter: Filter, aggregator: aggregator.ExactAggregator<R>): Promise<R>
  aggregate<R> (filter: Filter, aggregator: EntryAggregator<K, V, R>): Promise<R>

  /**
   * Perform an aggregating operation against all the entries.
   *
   * @typeParam R  the type of value returned by the {@link processor.EntryProcessor}
   *
   * @param aggregator  the {@link aggregator.EntryAggregator} that is used to aggregate across the specified entries of this Map
   */
  aggregate (aggregator: SimilaritySearch): Promise<QueryResult<K, V>[]>
  aggregate<R> (aggregator: aggregator.ExactAggregator<R>): Promise<R>
  aggregate<R> (aggregator: EntryAggregator<K, V, R>): Promise<R>

  /**
   * Freeze a server-maintained Count, Min, Max, Sum, Average or Distinct definition.
   * Registration is explicit. Each operation requires CacheService protocol 2 and
   * support on all storage owners. R describes the decoded result for this serializer.
   */
  continuousAggregation<R = unknown> (predicate: Filter, agent: EntryAggregator<K, V>): ContinuousAggregation<R>

  /**
   * Invoke the passed {@link processor.EntryProcessor} against the entry specified by the
   * passed key, returning the result of the invocation.
   *
   * @typeParam R  the type of value returned by the {@link processor.EntryProcessor}
   *
   * @param key        the key to process it is not required to exist within the Map
   * @param processor  the {@link processor.EntryProcessor} to use to process the specified key
   *
   * @return the result of the invocation as returned from the {@link processor.EntryProcessor}
   */
  invoke<R> (key: K, processor: EntryProcessor<K, V, R>): Promise<R | null>

  /**
   * Invoke the passed {@link processor.EntryProcessor} against the entries specified by the
   * passed keys, returning the result of the invocation for each.
   *
   * @typeParam R  the type of value returned by the {@link processor.EntryProcessor}
   *
   * @param processor  the {@link processor.EntryProcessor} to use to process the specified keys
   *
   * @return a Map containing the results of invoking the {@link processor.EntryProcessor}
   *         against each of the specified keys
   */
  invokeAll<R> (processor: EntryProcessor<K, V, R>): Promise<Map<K, R>>

  /**
   * Invoke the passed EntryProcessor against the entries specified by the passed keys,
   * returning the result of the invocation for each.
   * An empty iterable returns an empty Map without invoking the processor or invalidating near readers.
   *
   * @typeParam R  the type of value returned by the {@link processor.EntryProcessor}
   *
   * @param keys       the keys to process these keys are not required to exist within the Map
   * @param processor  the {@link processor.EntryProcessor} to use to process the specified keys
   */
  invokeAll<R> (keys: Iterable<K>, processor: EntryProcessor<K, V, R>): Promise<Map<K, R>>

  /**
   * Invoke the passed {@link processor.EntryProcessor} against the set of entries that are selected by the
   * given {@link filter.Filter}, returning the result of the invocation for each.
   * <p>
   * Unless specified otherwise, implementations will perform this operation in two steps:
   * 1. use the filter to retrieve a matching entry set
   * 2. apply the agent to every filtered entry.
   *
   * This algorithm assumes that the agent's processing does not affect the result of the specified filter evaluation,
   * since the filtering and processing could be performed in parallel on different threads. If this assumption does
   * not hold, the processor logic has to be idempotent, or at least re-evaluate the filter. This could be easily
   * accomplished by wrapping the processor with the {@link processor.ConditionalProcessor}.
   *
   * @typeParam R  the type of value returned by the {@link processor.EntryProcessor}
   *
   * @param filter     a {@link filter.Filter} that results in the set of keys to be processed
   * @param processor  the {@link processor.EntryProcessor} to use to process the specified keys
   */
  invokeAll<R> (filter: Filter, processor: EntryProcessor<K, V, R>): Promise<Map<K, R>>

  /**
   * Allows registration of a handler to be notified of cache lifecycle events.
   *
   * @param eventName  the event
   * @param handler    the event handler
   */
  on (eventName: MapLifecycleEvent.RELEASED | MapLifecycleEvent.TRUNCATED | MapLifecycleEvent.DESTROYED, handler: (cacheName: string) => void): void

  /**
   * Listen to all entries, optionally omitting old and new values.
   * To listen to a boolean key, pass the key and an explicit third `isLite` argument.
   */
  addMapListener (listener: event.MapListener<K, V>, isLite: boolean): Promise<void>

  /**
   * Add a {@link event.MapListener} that will receive events (inserts,
   * updates, deletes) that occur against the map, with the key, old-value
   * and new-value included.
   *
   * @param listener     the {@link event.MapListener} to receive events
   * @param keyOrFilter  the optional the key that identifies the entry for which to raise events or a filter that
   *                     will be passed MapEvent objects to select from; a {@link event.MapEvent} will be delivered to the
   *                     listener only if the filter evaluates to true for that {@link event.MapEvent}
   *                     (see {@link filter.MapEventFilter});
   *                     `null` is equivalent to a filter that always returns `true`
   * @param isLite       optionally pass `true` to indicate that the MapEvent objects do not have to include the
   *                     old or new values in order to allow optimizations
   * @param signal       cancel a pending listener change
   */
  addMapListener (listener: event.MapListener<K, V>, keyOrFilter?: ListenerSelector<K>, isLite?: boolean, signal?: AbortSignal): Promise<void>

  /**
   * Remove a standard map listener that previously signed up for all
   * events. This has the same result as the following call:
   *
   * @param listener     the {@link event.MapListener} to receive events
   * @param keyOrFilter  the key or filter passed to a previous addMapListener invocation
   * @param signal       cancel a pending removal
   */
  removeMapListener (listener: event.MapListener<K, V>, keyOrFilter?: ListenerSelector<K>, signal?: AbortSignal): Promise<void>;

  /**
   * Filter source events and extract the old and new values on the server.
   * Pass null for all entries. The signal covers registration only.
   * Close the returned subscription to stop this callback.
   */
  listenProjected<R> (predicate: Filter | null, property: ValueExtractor,
                      callback: (change: event.ProjectedEvent<K, R>) => void, signal?: AbortSignal): Promise<event.ProjectionSubscription>

  /**
   * Add an index to this map.
   *
   * @remarks
   * Adds an index to this map. Example:
   * ```javascript
   * cache.addIndex(Extractors.extract('name'))
   * ```
   *
   * @param extractor   The ValueExtractor object that is used to extract
   *                    an indexable Object from a value stored in the
   *                    indexed Map. Must not be null.
   * @param ordered     Set to true to create an ordered index.
   * @param comparator  Compares values produced by the extractor for an ordered
   *                    index. Omit to use their natural order.
   *
   * @returns            A Promise<void> that resolves when the operation
   *                     completes.
   */
  addIndex (extractor: ValueExtractor | BinaryQuantIndex, ordered?: boolean, comparator?: Comparator): Promise<void>

  /**
   * Returns a Set view of the keys contained in this map.
   * The set is backed by the map, so changes to the map are
   * reflected in the set, and vice-versa.  If the map is modified
   * while an iteration over the set is in progress (except through
   * the iterator's own <tt>remove</tt> operation), the results of
   * the iteration are undefined.  The set supports element removal,
   * which removes the corresponding mapping from the map.
   *
   * @return a set view of the keys contained in this map
   */
  keys (): Promise<util.PagedRemoteSet<K>>

  /**
   * Return a set view of the keys contained in this map for entries that
   * satisfy the criteria expressed by the filter.
   *
   * Unlike the {@link #keySet()} method, the set returned by this method may
   * not be backed by the map, so changes to the set may not be reflected in the
   * map, and vice-versa.
   *
   * @param filter      the {@link filter.Filter} object representing the criteria that the
   *                    entries of this map should satisfy
   *
   * @return a set of keys for entries that satisfy the specified criteria
   */
  keys (filter: Filter): Promise<RemoteSet<K>>

  /**
   * Returns a Set view of the mappings contained in this map.
   * The set is backed by the map, so changes to the map are
   * reflected in the set, and vice-versa.  If the map is modified
   * while an iteration over the set is in progress (except through
   * the iterator's own `remove` operation) the results of the iteration
   * are undefined.  The set supports element removal, which removes
   * the corresponding mapping from the map.
   *
   * @return a set view of the mappings contained in this map
   */
  entries (): Promise<util.PagedRemoteSet<MapEntry<K, V>>>

  /**
   * Return a set view of the entries contained in this map that satisfy the
   * criteria expressed by the filter.  Each element in the returned set is a
   * {@link MapEntry}.
   *
   * Unlike the {@link #entrySet()} method, the set returned by this method
   * may not be backed by the map, so changes to the set may not be reflected
   * in the map, and vice-versa.
   *
   * @param filter      the {@link filter.Filter} object representing the criteria that the
   *                    entries of this map should satisfy
   * @param comparator  the {@link util.Comparator} object which imposes an ordering on
   *                    entries in the resulting set; or `null` if the
   *                    entries' values natural ordering should be used
   *
   * @return a set of entries that satisfy the specified criteria
   */
  entries (filter: Filter, comparator?: Comparator): Promise<RemoteSet<MapEntry<K, V>>>

  /**
   * Remove an index from this `NamedMap`.
   *
   * Removes an index to this `NamedMap`. Example:
   * ```javascript
   * cache.removeIndex(Extractors.extract('name'))
   * ```
   *
   * @param extractor  The {@link extractor.ValueExtractor} object that is used to extract
   *                   an indexable Object from a value stored in the
   *                   indexed Map. Must not be `null`.
   *
   * @return  A `Promise` that resolves when the operation completes.
   */
  removeIndex (extractor: ValueExtractor | BinaryQuantIndex): Promise<void>

  /**
   * Returns a Set view of the values contained in this map.
   * The collection is backed by the map, so changes to the map are
   * reflected in the collection, and vice-versa.  If the map is
   * modified while an iteration over the collection is in progress
   * (except through the iterator's own `remove` operation),
   * the results of the iteration are undefined.
   *
   * @return a `Promise` that resolves to the values in the set
   */
  values (): Promise<util.PagedRemoteSet<V>>

  /**
   * Return a Set of the values contained in this map that satisfy the
   * criteria expressed by the filter.
   * <p>
   * Unlike the {@link #values()} method, the collection returned by this
   * method may not be backed by the map, so changes to the collection may not
   * be reflected in the map, and vice-versa.
   *
   * @param filter     the {@link filter.Filter} object representing the criteria that the
   *                   entries of this map should satisfy
   * @param comparator the {@link util.Comparator} object which imposes an ordering on
   *                   entries in the resulting set; or <tt>null</tt> if the
   *                   entries' values natural ordering should be used
   *
   * @return a `Promise` that resolves to the values in the set that satisfy
   *         the specified criteria
   */
  values (filter: Filter, comparator?: Comparator): Promise<RemoteSet<V>>

  /** Navigate fresh server pages. Requires the #228 and #248 proxy fixes. */
  entryPager (filter: Filter, pageSize: number, comparator?: Comparator): QueryPager<MapEntry<K, V>>
  keyPager (filter: Filter, pageSize: number): QueryPager<K>
  valuePager (filter: Filter, pageSize: number, comparator?: Comparator): QueryPager<V>

  /**
   * Stream one entry per response, without materializing a set. Iteration
   * starts the RPC. A terminal failure rejects iteration after earlier rows.
   */
  streamEntries (filter?: Filter, options?: QueryStreamOptions): QueryIterator<MapEntry<K, V>>

  /** Stream matching keys in server order. Break out of the loop to cancel. */
  streamKeys (filter?: Filter, options?: Pick<QueryStreamOptions, 'signal'>): QueryIterator<K>

  /** Stream matching values in server order, including repeated and null values. */
  streamValues (filter?: Filter, options?: QueryStreamOptions): QueryIterator<V>

  /**
   * Release local resources associated with instance.
   */
  release (): Promise<void>
}

/**
 * A map entry (key-value pair).
 */
export interface MapEntry<K, V> {

  /**
   * Returns the key corresponding to this entry.
   *
   * @return the key corresponding to this entry
   */
  key: K

  /**
   * Returns the value corresponding to this entry.
   *
   * @return the value corresponding to this entry
   */
  value: V
}

/**
 * A Map-based data-structure that manages entries across one or more processes.
 * Entries are typically managed in memory, and are often comprised of data
 * that is also stored in an external system, for example a database, or data
 * that has been assembled or calculated at some significant cost.  Such
 * entries are referred to as being <i>cached</i>.
 *
 * @typeParam K  the type of the map entry keys
 * @typeParam V  the type of the map entry values
 */
export interface NamedCache<K, V> extends NamedMap<K, V> {

  /**
   * Associates the specified value with the specified key in this map. If the
   * map previously contained a mapping for this key, the old value is replaced.
   *
   * @param key    the key with which the specified value is to be associated
   * @param value  the value to be associated with the specified key
   * @param ttl    the expiry time in millis (optional)
   *
   * @return a `Promise` resolving to the previous value associated with specified key,
   *         or `null` if there was no mapping for key. A `null` return can also indicate that the map
   *         previously associated `null` with the specified key, if the implementation supports `null` values
   */
  set (key: K, value: V, ttl?: number): Promise<V | null>;

  /**
   * If the specified key is not already associated with a value (or is mapped to null) associates
   * it with the given value and returns `nul`l, else returns the current value.
   *
   * @param key    the key with which the specified value is to be associated
   * @param value  the value to be associated with the specified key
   * @param ttl    the expiry time in millis
   *
   * @return a `Promise` resolving to the previous value associated with the specified key, or
   *         `null` if there was no mapping for the key. (A `null` return can also indicate that the map previously
   *         associated `null` with the key, if the implementation supports `null` values.)
   */
  setIfAbsent (key: K, value: V, ttl?: number): Promise<V | null>
}


/**
 * Class NamedCacheClient is a client to a NamedCache which is a Map that
 * holds resources shared among members of a cluster.
 *
 * All methods in this class return a Promise that eventually either
 * resolves to a value (as described in the NamedCache) or an error
 * if any exception occurs during the method invocation.
 *
 * This class also extends EventEmitter and emits the following
 * events:
 * 1. {@link MapLifecycleEvent.DESTROYED}: when the underlying cache is destroyed
 * 2. {@link MapLifecycleEvent.TRUNCATED}: when the underlying cache is truncated
 * 3. {@link MapLifecycleEvent.RELEASED}: when the underlying cache is released
 *
 * @typeParam K  the type of the cache keys
 * @typeParam V  the type of the cache values
 */
export class NamedCacheClient<K = any, V = any>
  extends EventEmitter
  implements NamedCache<K, V> {

  /**
   * @internal
   * The session with the remote Coherence cluster.
   */
  private readonly session: Session
  /**
   * The name of the Coherence `NamedCache`.
   */
  private readonly cacheName: string
  /**
   * The {@link Serializer} that will be used to ser/deser message payloads.
   */
  private readonly serializer: Serializer
  /** @internal Key identities are valid only for this cache handle. */
  readonly keySpace: KeySpace
  /**
   * @internal
   * The `gRPC` service client.
   */
  private readonly client: NamedCacheServiceClient | CacheClient
  /**
   * @internal
   * The `gRPC` request factory.
   */
  private readonly requestFactory: RequestFactory<K, V>
  /**
   * @internal
   * Events handling is a complex beast. So, best handled
   * by a separate class.
   */
  private readonly mapEventsHandler: MapEventsManager<K, V>
  /**
   * @internal
   * The internalEventEmitter is used by Session and this class for internal purposes. This
   * allows any asynchronous communication between Session | NamedCacheClient | MapEventsManager
   * to be handled independent of the eventual events seen by the client application.
   */
  private readonly internalEmitter: EventEmitter = new EventEmitter()
  private aggregationLifetime?: AbortController

  /**
   * Create a new NamedCacheClient with the specified address and cache name.
   *
   * @param cacheName   the name of the coherence NamedCache
   * @param session     the session with the Coherence cluster
   * @param serializer  the serializer used to ser/deser messages
   * @param fronts      local fronts for this cache across session formats
   */
  constructor (cacheName: string, session: Session, serializer: Serializer, private readonly fronts = new NearCacheGroup()) {
    super()

    this.cacheName = cacheName
    this.session = session
    this.serializer = serializer
    this.keySpace = new KeySpace(serializer)

    this.requestFactory = new RequestFactory(this.cacheName, this.session.scope, this.serializer)
    this.client = session.options.cacheProtocol === 'v1'
      ? new CacheClient(session, cacheName, serializer.format, this.keySpace, () => this.notifyDestroyed())
      : new NamedCacheServiceClient(session.address, session.channelCredentials, session.clientOptions)

    // We maintain two separate EventEmitters;
    //
    // 1. The NamedCacheClient itself is an EventEmitter that is used by the client / application.
    //    Any client application that wishes to listen for CacheLifecycle events can simply
    //    use the ObservableMap interface and register EventListeners. ObservableMap provides
    //    the 'on()' method that can be used to register Listeners.
    //
    // 2. The internalEventEmitter is used by Session and this class for internal purposes. This
    //    allows any asynchronous communication between Session | NamedCacheClient | MapEventsManager
    //    to be handled independent of the eventual events seen by the client application.
    this.setupEventHandlers()

    // Now open the events channel.
    this.mapEventsHandler = new MapEventsManager(this as NamedMap<K, V>,
        this.session, this.client, this.serializer, this.internalEmitter)
  }

  /**
   * @internal
   * Flag to track released state.
   */
  private _released: boolean = false

  /**
   * @inheritDoc
   */
  get released () {
    return this._released
  }

  /**
   * @inheritDoc
   */
  get ready () {
    return this.promisify<boolean>((resolve, reject) => {
      const request = this.requestFactory.ready()
      this.client.isReady(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        if (err || !resp) {
          reject(err)
        } else {
          resolve(resp.getValue())
        }
      })
    })
  }

  // ----- public functions -------------------------------------------------

  /**
   * @internal
   * Flag to track destroyed state.
   */
  private _destroyed: boolean = false

  /**
   * @inheritDoc
   */
  get destroyed () {
    return this._destroyed
  }

  /**
   * @inheritDoc
   */
  get empty (): Promise<boolean> {
    const self = this
    return this.promisify((resolve, reject) => {
      const request = this.requestFactory.empty()
      self.client.isEmpty(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        // @ts-ignore
        self.resolveValue(resolve, reject, err, () => resp ? resp.getValue() : resp)
      })
    })
  }

  /**
   * @inheritDoc
   */
  get size () {
    return this.promisify<number>((resolve, reject) => {
      const request = this.requestFactory.size()
      request.setCache(this.cacheName)
      this.client.size(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        if (err || !resp) {
          reject(err)
        } else {
          resolve(resp.getValue())
        }
      })
    })
  }

  /**
   * @inheritDoc
   */
  get name () {
    return this.cacheName
  }

  /**
   * @inheritDoc
   */
  get active () {
    return !this.released && !this.destroyed
  }

  /**
   * Return the {@link Serializer} used by this client.
   *
   * @return the {@link Serializer} used by this client
   */
  getSerializer (): Serializer {
    return this.serializer
  }

  /**
   * Internal method to return RequestFactory.
   *
   * @return An instance of RequestFactory
   */
  getRequestFactory (): RequestFactory<K, V> {
    return this.requestFactory
  }

  /**
   * @inheritDoc
   */
  hasEntry (key: K, value: V): Promise<boolean> {
    const self = this
    return this.promisify((resolve, reject) => {
      const request = self.requestFactory.containsEntry(key, value)
      self.client.containsEntry(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        // @ts-ignore
        self.resolveValue(resolve, reject, err, () => resp ? resp.getValue() : resp)
      })
    })
  }

  /**
   * @inheritDoc
   */
  aggregate<R> (agent: aggregator.ExactAggregator<R>): Promise<R>
  aggregate<R> (selection: Iterable<K> | Filter, agent: aggregator.ExactAggregator<R>): Promise<R>
  aggregate<R = any> (kfa: Iterable<K> | Filter | EntryAggregator<K, V, R>, agg?: EntryAggregator<K, V, R>): Promise<any>
  async aggregate<R = any> (kfa: Iterable<K> | Filter | EntryAggregator<K, V, R>, agg?: EntryAggregator<K, V, R>): Promise<any> {
    const self = this
    // v1 distinguishes "all entries" from an explicitly empty key collection.
    const request = self.client instanceof CacheClient && !agg
      ? self.requestFactory.aggregate(Filters.always(), kfa as EntryAggregator<K, V, R>)
      : self.requestFactory.aggregate(kfa, agg, self.client instanceof CacheClient)
    const bytes = request.getAggregator_asU8()
    const pof = self.serializer instanceof PofContext
    const plan = pof ? pofAggregatePlan(bytes) : jsonAggregatePlan(bytes)
    const expected = !agg || !hasReducer(plan) ? undefined : kfa instanceof Filter
      ? this.selection(kfa, request).keys : this.requestedKeys(request.getKeysList_asU8())
    const reducers = pof && plan.kind !== 'value' ? { plan, space: self.keySpace, expected } : undefined
    const numericPlan = pof ? numericResultPlan(plan) : undefined
    const recordMode = plan.kind === 'value' ? plan.recordMode : undefined

    return this.promisify((resolve, reject) => {
      self.client.aggregate(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        self.resolveValue(resolve, reject, err, () => {
          if (plan.kind !== 'value' && !resp) throw new TypeError(pof ? 'Missing POF aggregation result' : 'Missing JSON aggregation result')
          if (self.serializer instanceof PofContext) {
            if (recordMode !== undefined) {
              if (!resp) throw new Error('Missing POF query record')
              return self.serializer.deserializeQueryRecord(resp.getValue_asU8(), recordMode)
            }
            if (numericPlan && !resp) throw new Error('Missing POF numeric aggregation result')
            const value = resp ? self.serializer.deserializeResult(resp.getValue_asU8(), numericPlan, reducers) : undefined
            if (plan.kind === 'value' && plan.searchLimit !== undefined) checkSearchResults(value, plan.searchLimit)
            return value
          }
          const payload = resp?.getValue_asU8()
          // Only v1 delivers a typed, empty BytesValue for a null scalar.
          if (plan.kind === 'value' && (plan.numeric === 'Long' || plan.numeric === 'Double') &&
              (!payload || (!payload.length && !(self.client instanceof CacheClient)))) {
            throw new TypeError('Missing JSON numeric aggregation result')
          }
          return payload ? jsonAggregateResult(payload, plan, self.serializer, self.keySpace, expected) : undefined
        })
      })
    })
  }

  continuousAggregation<R = unknown> (predicate: Filter, agent: EntryAggregator<K, V>): ContinuousAggregation<R> {
    if (!this.active) throw new Error('Cache is inactive')
    this.aggregationLifetime ??= new AbortController()
    return defineAggregation<K, V, R>(this, this.session, this.aggregationLifetime.signal, predicate, agent, encoded => {
      if (this.serializer instanceof PofContext) return bytes => this.controlResult<R>(bytes)
      const plan = jsonAggregatePlan(encoded)
      if (plan.kind !== 'value' || plan.numeric === 'Long' || plan.numeric === 'Double') {
        throw new TypeError('Unsupported continuous aggregator')
      }
      return bytes => jsonAggregateResult(bytes, plan, this.serializer, this.keySpace) as R | null
    })
  }

  /**
   * @inheritDoc
   */
  async invoke<R = any> (key: K, processor: EntryProcessor<K, V, R>): Promise<R | null> {
    const self = this
    const request = self.requestFactory.invoke(key, processor)
    const plan = self.prepareProcessorResult(request)
    return this.mutateUnary<R | null>(request, (resolve, reject) => {
      self.client.invoke(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        self.resolveValue<R | null>(value => resolve(value ?? null), reject, err, () => self.processorResult<R>(resp?.getValue_asU8() ?? new Uint8Array(), plan))
      })
    })
  }

  /**
   * @inheritDoc
   */
  async invokeAll<R = any> (keysOrFilterOrProcessor: Iterable<K> | Filter | EntryProcessor<K, V, R>, processor?: EntryProcessor<K, V, R>): Promise<Map<K, R>> {
    const self = this
    let keysOrFilter: Iterable<K> | Filter
    if (processor) {
      // Two args invocation
      if (keysOrFilterOrProcessor instanceof Filter) {
        keysOrFilter = keysOrFilterOrProcessor
      } else if (isIterableType(keysOrFilterOrProcessor)) {
        keysOrFilter = keysOrFilterOrProcessor
      } else {
        throw new Error('invokeAll() takes only one processor as argument')
      }
    } else {
      // One arg (which is a EntryProcessor)
      keysOrFilter = Filters.always()
      processor = keysOrFilterOrProcessor as EntryProcessor
    }

    const request = self.requestFactory.invokeAll(keysOrFilter, processor)
    const plan = self.prepareProcessorResult(request)
    if (!(keysOrFilter instanceof Filter) && request.getKeysList().length === 0) {
      if (!this.active) throw new Error('Cache is inactive')
      return new WireKeyMap<K, R>(this.keySpace)
    }
    const expected = keysOrFilter instanceof Filter
      ? this.selection(keysOrFilter, request).keys : this.requestedKeys(request.getKeysList_asU8())
    return this.mutate(() => request.getKeysList_asU8(), () =>
      this.doInvokeAll<R>(self.client.invokeAll(request, this.session.callOptions()),
        bytes => this.processorResult<R>(bytes, plan),
        expected, !!plan))
  }

  forEach (action: (value: V, key: K, map: NamedMap<K, V>) => void, thisArg?: any): Promise<void>
  forEach (action: (value: V, key: K, map: NamedMap<K, V>) => void, keys: Iterable<K>, thisArg?: any): Promise<void>
  forEach (action: (value: V, key: K, map: NamedMap<K, V>) => void, filter: filter.Filter, thisArg?: any): Promise<void>
  forEach (action: ((value: V, key: K, map: NamedMap<K, V>) => void), keysOrFilter?: Iterable<K> | filter.Filter, thisArg?: any): Promise<void> {
    if (thisArg) {
      action.bind(thisArg)
    }
    if (keysOrFilter) {
      if (util.isIterableType(keysOrFilter)) {
        return this.promisify((resolve, reject) => {
          this.getAll(keysOrFilter as Iterable<K>)
            .then(entries => entries.forEach((value: V, key: K) => action(value, key, this)))
            .then(() => resolve(undefined))
            .catch(error => reject(error))
        })
      } else {
        return this.promisify((resolve, reject) => {
          this.entries(keysOrFilter as filter.Filter)
            .then(entries => {
              for (const entry of entries) {
                action(entry.value, entry.key, this)
              }
            })
            .then(() => resolve(undefined))
            .catch(error => reject(error))
        })
      }
    }
    return this.promisify((resolve, reject) => {
      this.entries(Filters.always())
        .then(entries => {
          for (const entry of entries) {
            action(entry.value, entry.key, this)
          }
        })
        .then(() => resolve(undefined))
        .catch(error => reject(error))
    })
  }

  /**
   * @inheritDoc
   */
  listenProjected<R> (predicate: Filter | null, property: ValueExtractor,
                      callback: (change: event.ProjectedEvent<K, R>) => void, signal?: AbortSignal): Promise<event.ProjectionSubscription> {
    return this.mapEventsHandler.listenProjected(predicate, property, callback, signal)
  }

  /** @inheritDoc */
  addMapListener (listener: event.MapListener<K, V>, keyOrFilterOrLite?: ListenerSelector<K> | boolean, isLite: boolean = false, signal?: AbortSignal): Promise<void> {
    if (arguments.length === 2 && typeof keyOrFilterOrLite === 'boolean') {
      return this.mapEventsHandler.registerFilterListener(listener, null, keyOrFilterOrLite)
    }
    if (keyOrFilterOrLite == null) {
      return this.mapEventsHandler.registerFilterListener(listener, null, isLite, signal)
    }
    if (keyOrFilterOrLite instanceof Filter) {
      return this.mapEventsHandler.registerFilterListener(listener, keyOrFilterOrLite, isLite, signal)
    }
    return this.mapEventsHandler.registerKeyListener(listener, keyOrFilterOrLite as K, isLite, signal)
  }

  /**
   * @inheritDoc
   */
  removeMapListener (listener: event.MapListener<K, V>, keyOrFilter?: ListenerSelector<K>, signal?: AbortSignal): Promise<void> {
    if (keyOrFilter != null) {
      return (keyOrFilter instanceof Filter)
        ? this.mapEventsHandler.removeFilterListener(listener, keyOrFilter, signal)
        : this.mapEventsHandler.removeKeyListener(listener, keyOrFilter, signal)
    }
    return this.mapEventsHandler.removeFilterListener(listener, null, signal)
  }

  /**
   * @inheritDoc
   */
  async addIndex (extractor: ValueExtractor | BinaryQuantIndex, ordered?: boolean, comparator?: Comparator): Promise<void> {
    const self = this
    const request = this.requestFactory.addIndex(extractor, ordered, comparator)
    return this.promisify((resolve, reject) => {
      self.client.addIndex(request, new Metadata(), this.session.callOptions(), (err: ServiceError | null) => {
        self.resolveValue(resolve, reject, err)
      })
    })
  }

  /**
   * @inheritDoc
   */
  entries (): Promise<util.PagedRemoteSet<MapEntry<K, V>>>
  entries (filter: Filter, comparator?: Comparator): Promise<RemoteSet<MapEntry<K, V>>>
  async entries (filter?: Filter, comp?: Comparator): Promise<RemoteSet<MapEntry<K, V>>> {
    if (!filter) {
      return Promise.resolve(new EntrySet(this))
    }

    const set = new LocalSet<MapEntry<K, V>>(comp ? new Map() : undefined)
    const request = this.requestFactory.entrySet(filter, comp)
    const scope = this.selection(filter, request)
    if (scope.associated || scope.keys) return collectQuery(this.entryRows(request, scope), set)
    return this.promisify((resolve, reject) => {
      const call = this.client.entrySet(request, this.session.callOptions())
      this.collectStream(call, set, (e: Entry) => {
        set.add(this.decodeEntry(e))
      }).then(resolve, reject)
    })
  }

  view (predicate: Filter, options?: ViewOptions): Promise<ContinuousQueryCache<K, V>> {
    return openView(this, predicate, options)
  }

  keyView (predicate: Filter, options?: ViewOptions): Promise<ContinuousKeySet<K>> {
    return openKeyView(this, predicate, options)
  }

  projectedView<R> (predicate: Filter, project: ViewProjection<V, R>, options?: ViewOptions): Promise<ProjectedView<K, R>> {
    return openProjectedView(this, predicate, project, options)
  }

  /** @internal One acknowledged subscription and snapshot generation. */
  async bootstrapView (predicate: Filter, options?: ViewOptions): Promise<ViewGeneration<K, V>> {
    return new ViewGeneration(this, this.serializer, this.internalEmitter, predicate, options).start()
  }

  extractedView<R> (predicate: Filter, property: ValueExtractor, options?: ViewOptions): Promise<ProjectedView<K, R>> {
    return openExtractedView<K, V, R>(this, predicate, property, options)
  }

  writableView (predicate: Filter, options?: ViewOptions): Promise<WritableView<K, V>> {
    return openWritableView(this, predicate, options)
  }

  /** @internal Start a managed view. Its owner can cancel even during initial load. */
  createView<R = V> (predicate: Filter, options?: ViewOptions, mode?: ViewMode<V, R>): LiveView<K, V, R> {
    if (!this.active) throw new Error('Cache is inactive')
    return LiveView.start<K, V, R>(this, this.serializer, this.internalEmitter, predicate, options, mode)
  }

  /** @internal Wait for an exact key subscription before admitting a near fill. */
  watchNearKey (id: KeyIdentity, invalidate: () => void): Promise<() => Promise<void>> {
    const bytes = this.keySpace.bytes(id)
    const listener = new InvalidationListener<K, V>()
    for (const type of Object.values(event.MapEventType)) listener.on(type, invalidate)
    listener.on(event.ListenerLifecycleEvent.RESET, invalidate)
    return this.mapEventsHandler.watchKey(listener, bytes).then(() => async () => {
      listener.removeAllListeners()
      await this.mapEventsHandler.detachKey(listener, bytes)
    })
  }

  /** @internal Remove a retired view even if the listener stream was lost. */
  async detachView (listener: event.MapListener<K, V>, selectors: filter.Filter[], timeout: number): Promise<void> {
    await this.mapEventsHandler.detachView(listener, selectors, timeout)
  }

  entryPager (filter: Filter, pageSize: number, comparator?: Comparator): QueryPager<MapEntry<K, V>> {
    return pager(this.serializer, filter, pageSize, comparator, (page, signal) =>
      this.streamEntries(page, { comparator: page.comparator, signal }))
  }

  keyPager (filter: Filter, pageSize: number): QueryPager<K> {
    return pager(this.serializer, filter, pageSize, undefined, (page, signal) => this.streamKeys(page, { signal }))
  }

  valuePager (filter: Filter, pageSize: number, comparator?: Comparator): QueryPager<V> {
    return pager(this.serializer, filter, pageSize, comparator, (page, signal) =>
      this.streamValues(page, { comparator: page.comparator, signal }))
  }

  streamEntries (filter: Filter = Filters.always(), options: QueryStreamOptions = {}): QueryIterator<MapEntry<K, V>> {
    return queryIterator(signal => {
      const request = this.requestFactory.entrySet(filter, options.comparator)
      return this.entryRows(request, this.selection(filter, request), signal)
    }, options.signal)
  }

  streamKeys (filter: Filter = Filters.always(), options: Pick<QueryStreamOptions, 'signal'> = {}): QueryIterator<K> {
    if ('comparator' in options && options.comparator !== undefined) {
      throw new TypeError('Key streams do not support a comparator')
    }
    return queryIterator(signal => {
      const request = this.requestFactory.keySet(filter)
      return this.keyRows(request, this.selection(filter, request), signal)
    }, options.signal)
  }

  streamValues (filter: Filter = Filters.always(), options: QueryStreamOptions = {}): QueryIterator<V> {
    return queryIterator(signal => {
      const request = this.requestFactory.values(filter, options.comparator)
      return this.valueRows(request, this.selection(filter, request), signal)
    }, options.signal)
  }

  private requestedKeys (keys: Uint8Array[]): Set<KeyIdentity> {
    return new Set(keys.map(bytes => this.keySpace.wireIdentity(bytes)))
  }

  private selection (filter: Filter, request: { getFilter_asU8 (): Uint8Array }): QuerySelection {
    const scope = querySelection(this.serializer, this.keySpace, filter, request.getFilter_asU8())
    // Only v0 can repeat rows for an association restriction.
    return scope.associated && this.client instanceof CacheClient ? {} : scope
  }

  private entryRows (request: EntrySetRequest, scope: QuerySelection, signal?: AbortSignal): AsyncGenerator<MapEntry<K, V>> {
    return this.query<Entry, MapEntry<K, V>>(call => this.client.entrySet(request, call), row => {
      if (scope.keys) {
        const key = takeQueryKey<K>(this.keySpace, scope.keys, row.getKey_asU8())
        return { key, value: this.serializer.deserialize(row.getValue_asU8()) }
      }
      const { key, value } = this.decodeEntry(row)
      return { key, value }
    }, signal, scope.associated ? row => row.getKey_asU8() : undefined)
  }

  private keyRows (request: KeySetRequest, scope: QuerySelection, signal?: AbortSignal): AsyncGenerator<K> {
    return this.query<BytesValue, K>(call => this.client.keySet(request, call),
      row => scope.keys ? takeQueryKey<K>(this.keySpace, scope.keys, row.getValue_asU8()) : this.decodeKey(row),
      signal, scope.associated ? row => row.getValue_asU8() : undefined)
  }

  private async * valueRows (request: ValuesRequest, scope: QuerySelection, signal?: AbortSignal): AsyncGenerator<V> {
    if (scope.keys || scope.associated) {
      // A value alone cannot establish membership or distinguish equal values
      // under different keys. Reuse the exact filter and comparator frames.
      const entries = new EntrySetRequest().setCache(request.getCache()).setScope(request.getScope())
        .setFormat(request.getFormat()).setFilter(request.getFilter()).setComparator(request.getComparator())
      for await (const row of this.entryRows(entries, scope, signal)) yield row.value
    } else {
      yield * this.query<BytesValue, V>(call => this.client.values(request, call),
        row => this.serializer.deserialize(row.getValue_asU8()), signal)
    }
  }

  /** @internal Unfiltered keys use the first BytesValue as a continuation cookie. */
  pagedKeys (signal?: AbortSignal): QueryIterator<K> {
    return queryIterator(stop => this.pages<BytesValue, K>(
      (cookie, options) => this.nextKeySetPage(cookie, options),
      row => row.getValue_asU8(), row => this.decodeKey(row), stop), signal)
  }

  /** @internal The first EntryResult contains only the cookie, even on the last page. */
  pagedEntries (signal?: AbortSignal): QueryIterator<MapEntry<K, V>> {
    return this.entryPages(row => {
      const entry = new NamedCacheEntry<K, V>(row.getKey_asU8(), row.getValue_asU8(), this.serializer)
      // Validate key identity before delivery while keeping values lazy.
      if (entry.key == null) throw new Error('Missing key in gRPC entry')
      return entry
    }, signal)
  }

  /** @internal Values are projected from entries, without deduplicating rows. */
  pagedValues (signal?: AbortSignal): QueryIterator<V> {
    return this.entryPages(row => this.serializer.deserialize(row.getValue_asU8()), signal)
  }

  private entryPages<T> (decode: (row: EntryResult) => T, signal?: AbortSignal): QueryIterator<T> {
    return queryIterator(stop => this.pages<EntryResult, T>(
      (cookie, options) => this.nextEntrySetPage(cookie, options),
      row => {
        if (row.getKey_asU8().length || row.getValue_asU8().length) throw new Error('Missing entry page header')
        return row.getCookie_asU8()
      }, decode, stop), signal)
  }

  private async * pages<R, T> (open: (cookie: Uint8Array | undefined, options: CallOptions) => ClientReadableStream<R>,
                               header: (row: R) => Uint8Array, decode: (row: R) => T, signal: AbortSignal): AsyncGenerator<T> {
    const options = this.session.callOptions()
    let cookie: Uint8Array | undefined
    do {
      signal.throwIfAborted()
      await this.waitForStream(signal, options.deadline)
      signal.throwIfAborted()
      if (!this.active) throw new Error('Cache closed while waiting for connection')
      if (options.deadline !== undefined && +options.deadline <= Date.now()) throw new Error('Query deadline exceeded')
      const call = open(cookie, options)
      cookie = undefined
      for await (const row of readQuery(call, signal)) {
        signal.throwIfAborted()
        if (cookie === undefined) cookie = header(row)
        else yield decode(row)
      }
      // Only clean EOF authorizes another RPC. An empty cookie terminates
      // after this page's data, while a page with no data can continue.
      if (cookie === undefined) throw new Error('Missing query page header')
    } while (cookie.length > 0)
  }

  /** @internal Validate the exact key frame and discard incomplete scans on failure. */
  streamViewKeys (filter: Filter, signal?: AbortSignal): AsyncGenerator<KeyIdentity> {
    return this.query<BytesValue, KeyIdentity>(
      call => this.client.keySet(this.requestFactory.keySet(filter), call),
      row => this.keySpace.fromBytes(row.getValue_asU8()), signal, undefined, true)
  }

  /** @internal A view also needs the original wire identity and value bytes. */
  streamViewEntries (filter: Filter, signal?: AbortSignal): AsyncGenerator<ViewEntry<K, V>> {
    return this.query<Entry, ViewEntry<K, V>>(
      call => this.client.entrySet(this.requestFactory.entrySet(filter), call),
      row => {
        const { key, value } = this.decodeEntry(row)
        const identity = this.keySpace.fromBytes(row.getKey_asU8(), key)
        return { key, value, identity, valueBytes: row.getValue_asU8() }
      }, signal, undefined, true)
  }

  /** @internal Read a projection, retaining present keys even for an omitted null result. */
  streamViewExtraction (filter: Filter, property: ValueExtractor, signal: AbortSignal): AsyncGenerator<ViewEntry<K, V>> {
    const extract = Processors.extract<K, V>(property)
    return this.query<Entry, ViewEntry<K, V>>(
      call => this.client.invokeAll(this.requestFactory.invokeAll(filter, extract), call),
      row => {
        const bytes = row.getKey_asU8()
        const key = deserializeKey<K>(this.serializer, bytes)
        const identity = this.keySpace.fromBytes(bytes, key)
        const valueBytes = row.getValue_asU8()
        const value = valueBytes.length ? this.serializer.deserialize(valueBytes) : null
        return { key, identity, value, valueBytes }
      }, signal, undefined, true)
  }

  private async * query<R, T> (open: (options: CallOptions) => ClientReadableStream<R>,
                               decode: (row: R) => T, signal?: AbortSignal,
                               distinctBy?: (row: R) => Uint8Array, discardOnError = false): AsyncGenerator<T> {
    signal?.throwIfAborted()
    const options = this.session.callOptions()
    await this.waitForStream(signal, options.deadline)
    signal?.throwIfAborted()
    if (!this.active) throw new Error('Cache closed while waiting for connection')
    // v0 can repeat rows for a partition restriction. Retain only those key frames,
    // leaving ordinary streams and their bounded read-ahead unchanged.
    const seen = distinctBy && new Set<string>()
    for await (const row of readQuery<R>(open(options), signal, discardOnError)) {
      signal?.throwIfAborted()
      if (seen && distinctBy) {
        const id = Buffer.from(distinctBy(row)).toString('base64')
        if (seen.has(id)) continue
        seen.add(id)
      }
      yield decode(row)
    }
  }

  /** grpc-js waitForReady cannot be cancelled. A late callback must never start an RPC. */
  private waitForStream (signal?: AbortSignal, deadline?: Deadline): Promise<void> {
    const ready = this.promisify<void>(resolve => resolve(), deadline)
    if (!signal) return ready
    return new Promise<void>((resolve, reject) => {
      const abort = addAbortListener(signal, () => reject(signal.reason))
      ready.finally(() => abort[Symbol.dispose]()).then(resolve, reject)
    })
  }

  private decodeKey (row: BytesValue): K {
    const key = deserializeKey<K>(this.serializer, row.getValue_asU8())
    if (key == null) throw new Error('Missing key in gRPC key set')
    return key
  }

  /** Decode both fields while a malformed filtered row can still fail the RPC. */
  private decodeEntry (row: Entry): MapEntry<K, V> {
    const entry = new NamedCacheEntry<K, V>(row.getKey_asU8(), row.getValue_asU8(), this.serializer)
    if (entry.key == null) throw new Error('Missing key in gRPC entry')
    void entry.value
    return entry
  }

  /**
   * @inheritDoc
   */
  keys (): Promise<util.PagedRemoteSet<K>>
  keys (filter: Filter): Promise<RemoteSet<K>>
  async keys (filter?: Filter): Promise<RemoteSet<K>> {
    const self = this
    if (!filter) {
      return Promise.resolve(new KeySet(this))
    }

    const keys = new WireKeyMap<K, boolean>(this.keySpace)
    const set = new LocalSet<K>(keys)
    const request = this.requestFactory.keySet(filter)
    const scope = this.selection(filter, request)
    if (scope.associated || scope.keys) return collectQuery(this.keyRows(request, scope), set)
    return this.promisify((resolve, reject) => {
      const call = self.client.keySet(request, this.session.callOptions())
      this.collectStream(call, set, (row: BytesValue) => {
        keys.setFromBytes(row.getValue_asU8(), () => true)
      }).then(resolve, reject)
    })
  }

  /**
   * @inheritDoc
   */
  async removeIndex (extractor: ValueExtractor | BinaryQuantIndex): Promise<void> {
    const self = this
    const request = this.requestFactory.removeIndex(extractor)
    return this.promisify((resolve, reject) => {
      self.client.removeIndex(request, new Metadata(), this.session.callOptions(), (err: ServiceError | null) => {
        self.resolveValue(resolve, reject, err)
      })
    })
  }

  /**
   * @inheritDoc
   */
  values (): Promise<util.PagedRemoteSet<V>>
  values (filter: Filter, comparator?: Comparator): Promise<RemoteSet<V>>
  async values (filter?: Filter, comparator?: Comparator): Promise<RemoteSet<V>> {
    const self = this
    if (!filter) {
      return Promise.resolve(new ValueSet(this))
    }

    const set = new LocalSet<V>(comparator ? new Map() : undefined)
    const request = this.requestFactory.values(filter, comparator)
    const scope = this.selection(filter, request)
    if (scope.associated || scope.keys) return collectQuery(this.valueRows(request, scope), set)
    return this.promisify((resolve, reject) => {
      const call = self.client.values(request, this.session.callOptions())
      this.collectStream(call, set, (row: BytesValue) => {
        set.add(self.serializer.deserialize(row.getValue_asU8()))
      }).then(resolve, reject)
    })
  }

  /**
   * @inheritDoc
   */
  clear (): Promise<void> {
    const self = this
    return this.mutateUnary<void>(undefined, (resolve, reject) => {
      self.client.clear(self.requestFactory.clear(), new Metadata(), this.session.callOptions(), (err: ServiceError | null) => {
        self.resolveValue(resolve, reject, err)
      })
    })
  }

  /**
   * @inheritDoc
   */
  has (key: K): Promise<boolean> {
    const self = this
    const request = self.requestFactory.containsKey(key)
    return this.promisify((resolve, reject) => {
      self.client.containsKey(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        // @ts-ignore
        self.resolveValue(resolve, reject, err, () => resp ? resp.getValue() : resp)
      })
    })
  }

  /**
   * @inheritDoc
   */
  hasValue (value: V): Promise<boolean> {
    const self = this
    const request = this.requestFactory.containsValue(value)
    return this.promisify((resolve, reject) => {
      self.client.containsValue(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        // @ts-ignore
        self.resolveValue(resolve, reject, err, () => resp ? resp.getValue() : resp)
      })
    })
  }

  /**
   * @inheritDoc
   */
  encoded (): EncodedPofMap<K> {
    if (this.serializer.format !== 'pof') throw new TypeError('Encoded access requires a POF map')
    const requests = new FrameRequests<K>(this.name, this.session.scope, this.serializer)
    const frame = (bytes: Uint8Array) => new PofFrame(bytes)
    const prepare = (id: KeyIdentity, bytes: Uint8Array): NearValue<PofFrame> => {
      const value = frame(bytes)
      Object.freeze(value)
      return { size: this.keySpace.bytes(id).length + bytes.length, read: () => value }
    }
    return {
      near: options => openNear(this, this.internalEmitter, this.fronts,
        (ids, bulk) => this.loadNear(ids, bulk, prepare), options),
      get: key => this.read(key).then(r => r.getPresent() ? frame(r.getValue_asU8()) : null),
      getAll: keys => this.readAll(keys, frame),
      set: (key, value, ttl) => this.write(requests, key, value, ttl)
        .then(bytes => bytes.length ? frame(bytes) : null),
      setAll: entries => this.writeAll(requests, entries)
    }
  }

  /** @inheritDoc */
  get (key: K): Promise<V | null> {
    return this.getOrDefault(key, null)
  }

  /**
   * @inheritDoc
   */
  getAll (keys: Iterable<K>): Promise<Map<K, V>> {
    return this.readAll<V>(keys)
  }

  private async readAll<T> (keys: Iterable<K>, decode?: (bytes: Uint8Array) => T): Promise<Map<K, T>> {
    const request = this.requestFactory.getAll(keys)
    return this.promisify((resolve, reject) => {
      const call = this.client.getAll(request, this.session.callOptions())
      this.doInvokeAll<T>(call, decode, this.requestedKeys(request.getKeyList_asU8())).then(resolve, reject)
    })
  }

  /**
   * @inheritDoc
   */
  getOrDefault (key: K, defaultValue: V | null): Promise<V | null> {
    return this.read(key).then(resp => resp.getPresent() ? this.toValue<V>(resp.getValue_asU8()) : defaultValue)
  }

  readBundler (options: ReadBundleOptions): ReadBundler<K, V> {
    if (!this.active) throw new Error('Cache is inactive')
    const stop = () => reader.close()
    const reader: ReadBundler<K, V> = new Bundler(options, this.keySpace,
      () => Number(this.session.callOptions().deadline ?? Infinity),
      (ids, signal, headers) => this.query<Entry, [KeyIdentity, Buffer]>(call => {
        const request = this.requestFactory.getAll([])
        for (const id of ids) request.addKey(this.keySpace.bytes(id))
        return this.client.getAll(request, headers ?? new Metadata(), call)
      }, row => [this.keySpace.fromBytes(row.getKey_asU8()), Buffer.from(row.getValue_asU8())],
      signal, undefined, true),
      bytes => this.toValue<V>(bytes),
      () => {
        this.internalEmitter.off(MapLifecycleEvent.DESTROYED, stop)
        this.internalEmitter.off(MapLifecycleEvent.RELEASED, stop)
      })
    this.internalEmitter.on(MapLifecycleEvent.DESTROYED, stop)
    this.internalEmitter.on(MapLifecycleEvent.RELEASED, stop)
    return reader
  }

  near (options?: NearCacheOptions): Promise<NearCache<K, V>> {
    const prepare = (id: KeyIdentity, value: Uint8Array): NearValue<V> => {
      this.toValue(value)
      const bytes = Buffer.from(value)
      return { size: id.length + bytes.length, read: () => this.serializer.deserialize(Buffer.from(bytes)) }
    }
    return openNear<K, V, V>(this, this.internalEmitter, this.fronts, (ids, bulk) => this.loadNear(ids, bulk, prepare),
      options)
  }

  private async loadNear<T> (ids: Set<KeyIdentity>, bulk: boolean,
                             prepare: (id: KeyIdentity, bytes: Uint8Array) => NearValue<T>): Promise<Map<KeyIdentity, NearValue<T>>> {
    const rows = new Map<KeyIdentity, NearValue<T>>()
    const add = (id: KeyIdentity, value: Uint8Array) => {
      if (!ids.has(id)) throw new Error('Unexpected key in near cache response')
      if (rows.has(id)) throw new Error('Duplicate key in near cache response')
      // Prepare the entire response before the store admits any rows.
      rows.set(id, prepare(id, value))
    }
    if (!bulk) {
      const id = ids.values().next().value!
      const response = await this.readRequest(() => this.requestFactory.getEncoded(this.keySpace.bytes(id)))
      if (response.getPresent()) add(id, response.getValue_asU8())
      return rows
    }
    return this.promisify((resolve, reject) => {
      const request = this.requestFactory.getAll([])
      for (const id of ids) request.addKey(this.keySpace.bytes(id))
      const call = this.client.getAll(request, this.session.callOptions())
      this.collectStream(call, rows, (row: Entry) => {
        add(this.keySpace.fromBytes(row.getKey_asU8()), row.getValue_asU8())
      }).then(resolve, reject)
    })
  }

  private read (key: K): Promise<OptionalValue> {
    return this.readRequest(() => this.requestFactory.get(key))
  }

  private readRequest (request: () => GetRequest): Promise<OptionalValue> {
    return this.promisify<OptionalValue>((resolve, reject) => {
      this.client.get(request(), new Metadata(), this.session.callOptions(), (err, resp) => {
        if (err || !resp) {
          reject(err ?? new Error('Missing gRPC get response'))
        } else {
          resolve(resp)
        }
      })
    })
  }

  /**
   * @inheritDoc
   */
  set (key: K, value: V, ttl?: number): Promise<V | null> {
    return this.write(this.requestFactory, key, value, ttl).then(bytes => this.toValue<V>(bytes))
  }

  private async write<T> (requests: RequestFactory<K, T>, key: K, value: T, ttl?: number): Promise<Uint8Array> {
    const request = requests.put(key, value, ttl)
    return this.mutateUnary<BytesValue>(request, (resolve, reject) => {
      this.client.put(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        if (err || !resp) {
          reject(err ?? new Error('Missing gRPC put response'))
        } else {
          resolve(resp)
        }
      })
    }).then(resp => resp.getValue_asU8())
  }

  /**
   * @inheritDoc
   */
  setAll (map: Map<K, V>): Promise<void> {
    return this.writeAll(this.requestFactory, map)
  }

  private async writeAll<T> (requests: RequestFactory<K, T>, map: Map<K, T>): Promise<void> {
    const request = requests.putAll(map)
    return this.mutateUnary<void>(() => request.getEntryList().map(entry => entry.getKey_asU8()), (resolve, reject) => {
      this.client.putAll(request, new Metadata(), this.session.callOptions(), (err: ServiceError | null) => {
        this.resolveValue(resolve, reject, err)
      })
    })
  }

  /**
   * @inheritDoc
   */
  setIfAbsent (key: K, value: V, ttl?: number): Promise<V> {
    const self = this
    const request = self.requestFactory.putIfAbsent(key, value, ttl)
    return this.mutateUnary<V>(request, (resolve, reject) => {
      self.client.putIfAbsent(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        // @ts-ignore
        self.resolveValue(resolve, reject, err, () => resp ? self.toValue(resp.getValue_asU8()) : resp)
      })
    })
  }

  /**
   * @inheritDoc
   */
  async delete (key: K): Promise<V> {
    const self = this
    const request = this.requestFactory.remove(key)
    return this.mutateUnary<V>(request, (resolve, reject) => {
      self.client.remove(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        // @ts-ignore
        self.resolveValue(resolve, reject, err, () => resp ? self.toValue(resp.getValue_asU8()) : resp)
      })
    })
  }

  /**
   * @inheritDoc
   */
  removeMapping (key: K, value: V): Promise<boolean> {
    const self = this
    const request = this.requestFactory.removeMapping(key, value)
    return this.mutateUnary<boolean>(request, (resolve, reject) => {
      self.client.removeMapping(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        // @ts-ignore
        self.resolveValue(resolve, reject, err, () => resp ? resp.getValue() : resp)
      })
    })
  }

  /**
   * @inheritDoc
   */
  replace (key: K, value: V): Promise<V> {
    const self = this
    const request = this.requestFactory.replace(key, value)
    return this.mutateUnary<V>(request, (resolve, reject) => {
      self.client.replace(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        // @ts-ignore
        self.resolveValue(resolve, reject, err, () => resp ? self.toValue(resp.getValue_asU8()) : resp)
      })
    })
  }

  /**
   * @inheritDoc
   */
  replaceMapping (key: K, value: V, newValue: V): Promise<boolean> {
    const self = this
    const request = this.requestFactory.replaceMapping(key, value, newValue)

    return this.mutateUnary<boolean>(request, (resolve, reject) => {
      self.client.replaceMapping(request, new Metadata(), this.session.callOptions(), (err, resp) => {
        // @ts-ignore
        self.resolveValue(resolve, reject, err, () => resp ? resp.getValue() : resp)
      })
    })
  }

  /**
   * @inheritDoc
   */
  async destroy (): Promise<void> {
    if (!this.active) return
    return this.mutate(undefined, () => this.lifecycle(MapLifecycleEvent.DESTROYED, (options, done) => {
      this.client.destroy(this.requestFactory.destroy(), new Metadata(), options, done)
    }))
  }

  /** Release is local and must also cancel a listener waiting for connectivity. */
  async release (): Promise<void> {
    if (this.active) this.internalEmitter.emit(MapLifecycleEvent.RELEASED, this.cacheName)
  }

  /** @inheritDoc */
  truncate (): Promise<void> {
    return this.mutate(undefined, () => this.lifecycle(MapLifecycleEvent.TRUNCATED, (options, done) => {
      this.client.truncate(this.requestFactory.truncate(), new Metadata(), options, done)
    }))
  }

  // A v1 lifecycle notification can precede the request's terminal response.
  // Require both, with a single timeout and no replay on stream loss.
  private async lifecycle (type: MapLifecycleEvent,
                           send: (options: CallOptions, done: (error: ServiceError | null) => void) => void): Promise<void> {
    const options = this.client instanceof CacheClient ? this.session.callOptions() : undefined
    await this.mapEventsHandler.ensureStream()
    if (!this.active) throw new Error('Cache closed during ' + type)
    return new Promise<void>((resolve, reject) => {
      const events = this.internalEmitter
      const timeout = Math.min(this.session.options.requestTimeoutInMillis, Number(options?.deadline ?? Infinity) - Date.now())
      if (timeout <= 0) return reject(new Error(type + ' deadline exceeded'))
      const timer = Number.isFinite(timeout) ? setTimeout(() => fail(new Error(type + ' timed out')), timeout) : undefined
      const cleanup = () => {
        clearTimeout(timer)
        events.off(type, complete)
        events.off(event.ListenerLifecycleEvent.RESET, fail)
        events.off(MapLifecycleEvent.RELEASED, closed)
        events.off(MapLifecycleEvent.DESTROYED, closed)
      }
      let acknowledged = !(this.client instanceof CacheClient)
      let notified = false
      const complete = () => {
        notified = true
        if (acknowledged) { cleanup(); resolve() }
      }
      const fail = (error: unknown) => { cleanup(); reject(error) }
      const closed = () => fail(new Error('Cache closed during ' + type))
      events.once(type, complete)
      events.once(event.ListenerLifecycleEvent.RESET, fail)
      events.once(MapLifecycleEvent.RELEASED, closed)
      if (type !== MapLifecycleEvent.DESTROYED) events.once(MapLifecycleEvent.DESTROYED, closed)
      try {
        send(options ?? this.session.callOptions(), error => {
          if (error) return fail(error)
          acknowledged = true
          if (notified) complete()
        })
      } catch (error) {
        fail(error)
      }
    })
  }

  /** @internal A sibling format received the destroy notification first. */
  notifyDestroyed (): void {
    if (this.active) this.internalEmitter.emit(MapLifecycleEvent.DESTROYED, this.cacheName)
  }

  // ----- helper functions -------------------------------------------------

  private mutateUnary<T> (request: { getKey_asU8(): Uint8Array } | (() => Uint8Array[]) | undefined,
                          logic: Parameters<typeof this.promisify<T>>[0]): Promise<T> {
    const keys = typeof request === 'object' ? () => [request.getKey_asU8()] : request
    return this.mutate(keys, () => this.promisify<T>(logic))
  }

  // Revoke old fills and prevent admission until the terminal outcome,
  // including conditional failures and ambiguous timeouts.
  private async mutate<T> (keys: (() => Uint8Array[]) | undefined, send: () => Promise<T>): Promise<T> {
    if (!this.active) throw new Error('Cache is inactive')
    const finish = this.fronts?.begin(this.keySpace, keys)
    try {
      return await send()
    } finally {
      finish?.()
    }
  }

  /**
   * Create a promise wrapping the provided execution logic. This logic will be called
   * when the `gRPC` client's channel is ready.
   *
   * @param logic execution logic
   * @param deadline optional outer deadline limiting readiness
   */
  promisify<T> (logic: (resolve: (value: T | PromiseLike<T>) => void, reject: (reason?: any) => void) => void, deadline?: Deadline): Promise<T> {
    const self = this
    return new Promise((resolve, reject) => {
      if (!self.active) {
        const message = 'Cache [' + this.cacheName + '] has been ' + (this.released ? 'released.' : 'destroyed.')
        return reject(new Error(message))
      }

      const readyBy = deadline === undefined ? self.readyTimeout() : Math.min(+self.readyTimeout(), +deadline)
      self.client.waitForReady(readyBy, error => {
        if (!self.active) return reject(new Error('Cache closed while waiting for connection'))
        if (error) {
          return reject(error)
        }
        // wrap reject with custom logic for handling unsupported gRPC operations
        let rejectWrapper: (reason?: any) => void = (reason?: any) => {
          if (!(self.client instanceof CacheClient) && reason?.code === 12) {
            reject(new Error("This operation is not supported by the current gRPC proxy. " +
            "Either upgrade the version of Coherence on the gRPC proxy or connect to" +
            " a gRPC proxy that supports the operation"))
          } else {
            reject(reason)
          }
        }
        try {
          logic(resolve, rejectWrapper)
        } catch (error) {
          reject(error)
        }
      })
    })
  }

  /**
   * The deadline for a `gRPC` channel to be ready.
   */
  readyTimeout(): Deadline {
    return Date.now() + this.session.options.readyTimeoutInMillis;
  }

  /**
   * Obtain the next page of entries from the cache.
   *
   * @param cookie  an opaque cookie for page tracking
   *
   * @return a {@link ClientReadableStream} to read entries from
   */
  nextEntrySetPage (cookie: Uint8Array | string | undefined, options = this.session.callOptions()): ClientReadableStream<EntryResult> {
    return this.client.nextEntrySetPage(this.requestFactory.pageRequest(cookie), options)
  }

  /**
   * Obtain the next page of keys from the cache.
   *
   * @param cookie  an opaque cookie for page tracking
   *
   * @return a {@link ClientReadableStream} to read keys from
   */
  nextKeySetPage (cookie: Uint8Array | string | undefined, options = this.session.callOptions()): ClientReadableStream<BytesValue> {
    return this.client.nextKeySetPage(this.requestFactory.pageRequest(cookie), options)
  }

  /**
   * Initialize event handlers for this client.
   *
   */
  protected setupEventHandlers () {
    const self = this
    self.internalEmitter.on(MapLifecycleEvent.DESTROYED, (cacheName: string) => {
      if (cacheName == self.cacheName) {
        // noinspection JSIgnoredPromiseFromCall
        self.mapEventsHandler.closeEventStream()
        if (self.client instanceof CacheClient) self.client.close()
        self._destroyed = true
        self.aggregationLifetime?.abort(new Error('Cache is destroyed'))
        self.emit(MapLifecycleEvent.DESTROYED, cacheName) // notify NamedCacheClient level listeners
      }
    })

    self.internalEmitter.on(MapLifecycleEvent.TRUNCATED, (cacheName: string) => {
      if (cacheName == self.cacheName) {
        self.emit(MapLifecycleEvent.TRUNCATED, cacheName) // notify NamedCacheClient level listeners
      }
    })

    self.internalEmitter.on(MapLifecycleEvent.RELEASED, (cacheName: string) => {
      if (cacheName == self.cacheName) {
        // noinspection JSIgnoredPromiseFromCall
        self.mapEventsHandler.closeEventStream()
        if (self.client instanceof CacheClient) self.client.close()
        self._released = true
        self.aggregationLifetime?.abort(new Error('Cache is released'))
        self.emit(MapLifecycleEvent.RELEASED, cacheName, this.serializer.format) // notify NamedCacheClient level listeners
      }
    })
  }

  /**
   * Resolve a promise.
   *
   * @param resolve  resolution callback handler
   * @param reject   failure callback handler
   * @param err      raised error, if any
   * @param fn       callback for obtaining a resolution value
   *
   */
  protected resolveValue<T> (resolve: (value?: T | PromiseLike<T>) => void,
                             reject: (reason?: any) => void,
                             err?: ServiceError | null,
                             fn?: () => T | undefined) {
    if (err) {
      reject(err)
    } else {
      try {
        return fn ? resolve(fn()) : resolve()
      } catch (error) {
        reject(error)
      }
    }
  }

  /**
   * Deserializes the provided bytes.
   *
   * @param value  bytes to decode
   *
   * @return the deserialized value
   */
  protected toValue<V> (value: Uint8Array): V | null {
    return (value && value.length > 0)
      ? this.getRequestFactory().serializer.deserialize(value)
      : null
  }

  private controlResult<R> (bytes: Uint8Array): R {
    return this.serializer instanceof PofContext
      ? this.serializer.deserializeResult(bytes) as R
      : this.toValue<R>(bytes) as R
  }

  private prepareProcessorResult (request: { getProcessor_asU8(): Uint8Array, setProcessor(value: Uint8Array): unknown }): ProcessorResultPlan | undefined {
    // Keep delayed dispatch bound to the same bytes as the captured result plan,
    // even when a custom serializer retains and later changes its output buffer.
    const bytes = Buffer.from(request.getProcessor_asU8())
    request.setProcessor(bytes)
    return processorResultPlan(this.serializer.format, bytes)
  }

  private processorResult<R> (bytes: Uint8Array, plan?: ProcessorResultPlan): R {
    if (this.serializer instanceof PofContext) {
      return this.serializer.deserializeResult(bytes, undefined, undefined,
        plan ? node => validateProcessorPof(node, plan) : undefined) as R
    }
    if (plan && this.serializer.format === 'json') validateProcessorJson(bytes, plan)
    return this.toValue<R>(bytes) as R
  }

  /**
   * Helper function for invokeAll calls.
   *
   * @param call    gRPC call/event emitter
   *
   * @return a `Promise` eventually resolving to Map containing the results of
   *         performing the invokeAll operation
   */
  protected doInvokeAll<T = any> (call: EventEmitter, decode?: (bytes: Uint8Array) => T,
                                  expected?: ReadonlySet<KeyIdentity>, waitForTerminal = false): Promise<Map<K, T>> {
    const serializer = this.getSerializer()
    const result = new WireKeyMap<K, T>(this.keySpace)
    const check = expected || serializer.format === 'json' ? { expected } : undefined
    return this.collectStream(call, result, (e: Entry) => {
      result.setFromBytes(e.getKey_asU8(), () => {
        const bytes = e.getValue_asU8()
        return decode ? decode(bytes) : serializer.deserialize(bytes)
      }, check)
    }, waitForTerminal)
  }

  /** Reject the entire read if a streamed row fails to decode. */
  private collectStream<T, R> (call: EventEmitter & { cancel?(): void }, result: R, add: (row: T) => void,
                               waitForTerminal = false): Promise<R> {
    return new Promise((resolve, reject) => {
      let failed = false
      let failure: unknown
      const onData = (row: T) => {
        if (failed) return
        try {
          add(row)
        } catch (error) {
          // A malformed mutation reply is not a remote terminal: drain without
          // publishing rows and keep near-cache fences until end/error/deadline.
          if (waitForTerminal) { failed = true; failure = error; return }
          call.removeListener(RequestStateEvent.DATA, onData)
          reject(error)
          call.cancel?.()
        }
      }
      call.on(RequestStateEvent.ERROR, reject)
      call.on(RequestStateEvent.COMPLETE, () => failed ? reject(failure) : resolve(result))
      call.on(RequestStateEvent.DATA, onData)
    })
  }
}
