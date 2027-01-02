/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { EventEmitter } from 'node:events'
import type { filter } from '../../filters'
import type { extractor } from '../../extractors'
import type { ViewEntry } from '../../named-cache-client'
import type { KeyIdentity } from '../../key-identity'
import { LiveView } from '../../live-view'
import { NearCacheGroup, openNear, type NearCacheOptions } from '../../near-cache'
import type { NearValue } from '../../near-store'
import { type processor, Processors } from '../../processors'
import type { ViewOptions } from '../../continuous-query-cache'
import type { ViewMode } from '../../view-generation'
import type { PofFrame } from '../../pof-frame'
import { binary } from './protocol'
import { inline } from './operations'
import type { CacheChannel } from './connection'
import type { Listeners } from './listeners'
import type { Requests } from './requests'

/** Adapt the shared bounded front and view engines to one subscribed channel.
 * The bootstrap and every repair use the same channel as both filter ACKs. */
export class Local<K, V> {
  private readonly fronts = new NearCacheGroup()
  readonly keySpace
  readonly addMapListener
  readonly detachView

  constructor (private readonly channel: CacheChannel, private readonly requests: Requests<K, V>,
               private readonly listeners: Listeners<K, V>, private readonly events: EventEmitter,
               private readonly isActive: () => boolean) {
    this.keySpace = requests.space
    this.addMapListener = listeners.subscribe.bind(listeners)
    this.detachView = listeners.detach.bind(listeners)
    channel.fence = keys => this.fronts.begin(this.keySpace, keys && (() => keys))
  }

  get active () { return this.isActive() }

  watchNearKey (id: KeyIdentity, invalidate: () => void) {
    return this.listeners.watch(this.keySpace.bytes(id), invalidate)
  }

  near<T> (options: NearCacheOptions | undefined, read: (frame: PofFrame) => T, encoded = false) {
    return openNear<K, V, T>(this, this.events, this.fronts, async ids => {
      const value = Array.from(ids, id => binary(this.channel.keys.fromFrame(this.keySpace.bytes(id)).routed))
      const rows = await this.requests.rows({ keys: true, selector: { type: 'List', value }, expected: ids })
      const result = new Map<KeyIdentity, NearValue<T>>()
      for (const row of rows) {
        const id = this.keySpace.fromBytes(row.key)
        // Validate the complete batch before admission, decode a fresh copy per hit.
        if (!encoded) read(row.value)
        const size = (encoded ? row.key.length : id.length) + row.value.toBuffer().length
        result.set(id, { size, read: () => read(row.value) })
      }
      return result
    }, options)
  }

  invoke<R> (key: K, agent: processor.EntryProcessor<K, V, R>) {
    return this.requests.invoke<R>(key, agent)
  }

  createView<R = V> (predicate: filter.Filter, options?: ViewOptions, mode?: ViewMode<V, R>) {
    this.channel.check()
    return LiveView.start<K, V, R>(this, this.requests.codec, this.events, predicate, options, mode)
  }

  async * streamViewKeys (predicate: filter.Filter, signal?: AbortSignal) {
    const result = await this.requests.scan(this.requests.select(predicate, true), true, undefined, signal, true)
    for (const row of result.rows) {
      result.check()
      yield this.keySpace.fromBytes(row.key)
    }
  }

  streamViewExtraction (predicate: filter.Filter, property: extractor.ValueExtractor, signal: AbortSignal) {
    return this.streamViewEntries(predicate, signal, property)
  }

  async * streamViewEntries (predicate: filter.Filter, signal?: AbortSignal,
                             property?: extractor.ValueExtractor): AsyncGenerator<ViewEntry<K, V>> {
    const codec = this.requests.codec
    const agent = property && inline(codec.serializeControl('processor', Processors.extract(property)))
    const result = await this.requests.scan(this.requests.select(predicate, true), false, agent, signal, true)
    for (const row of result.rows) {
      result.check()
      const [identity, key] = this.keySpace.read<K>(row.key)
      const valueBytes = row.value.toBuffer()
      const value = codec.deserialize(valueBytes) as V
      result.check()
      yield { key, identity, valueBytes, value }
    }
  }
}
