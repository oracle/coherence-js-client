/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { filter, Filters } from '../../filters'
import type { util } from '../../util'
import { KeyIdentity, KeySpace } from '../../key-identity'
import { BinaryQuantIndex } from '../../vectors'
import { WireKeyMap } from '../../wire-key-map'
import { PofFrame } from '../../pof-frame'
import type { PofContext } from '../../pof-context'
import type { PofValue } from '../../pof'
import { pofAggregatePlan } from '../../aggregate-result'
import { processorResultPlan } from '../../processor-result'
import { aggregateReader, processorResult } from '../../pof-operation-result'
import { querySelection } from '../../query-selection'
import { fenced, type CacheChannel, type Command } from './connection'
import type { Key } from './keys'
import { binary } from './protocol'
import * as op from './operations'
import { pageCommand, type PageSpec, type PageState } from './pages'

export class Requests<K, V> {
  readonly space: KeySpace

  constructor (private readonly channel: CacheChannel, readonly codec: PofContext) {
    this.space = new KeySpace(codec)
  }

  call<T> (request: Command<T>, mutation = false, signal?: AbortSignal, keys?: Buffer[]) {
    const run = () => this.channel.execute(send => send(request, mutation), signal)
    return mutation ? fenced(this.channel, keys, run) : run()
  }

  ready () {
    return this.channel.execute(async (send, limit) => {
      const value = await send(op.ready)
      // A close or connection loss can follow the reply in the same chunk.
      // Never return a readiness observation for a retired channel.
      this.channel.check()
      limit.throwIfAborted()
      return value
    })
  }

  private batch (items: Iterable<K>) {
    this.channel.check()
    const keys: Key[] = []
    const expected = new Set<KeyIdentity>()
    let bytes = 0
    for (const item of items) {
      const key = this.channel.keys.freeze(item)
      const identity = this.space.wireIdentity(key.frame)
      if (expected.has(identity)) throw new TypeError('Duplicate Extend key')
      expected.add(identity)
      keys.push(key)
      bytes += key.routed.length
      op.checkBudget(keys.length, bytes)
    }
    const selector: PofValue = { type: 'List', value: keys.map(k => binary(k.routed)) }
    return { target: { keys: true, expected, selector }, keys, bytes }
  }

  select (source: filter.Filter | Iterable<K>, query = false): op.Selection {
    if (!(source instanceof filter.Filter)) return this.batch(source).target
    if (!query && source instanceof filter.KeyAssociatedFilter) throw new TypeError('Association is query-only')
    const bytes = this.codec.serializeControl('filter', source)
    const expected = querySelection(this.codec, this.space, source, bytes).keys
    return { keys: false, expected, selector: op.inline(bytes) }
  }

  async rows (selection: op.Selection, agent?: PofValue, signal?: AbortSignal, noRows = false, view = false) {
    signal?.throwIfAborted()
    this.channel.check()
    if (selection.expected?.size === 0) return []
    const transfer = new op.Transfer(this.space, selection, agent, noRows)
    // Retiring a view must not cancel a shared socket mid-reply. Drain the
    // current bounded response, checking cancellation before each new page.
    const run = () => this.channel.execute((send, limit) =>
      transfer.run(send, signal && view ? AbortSignal.any([signal, limit]) : limit), view ? undefined : signal)
    if (!agent || view) return run()
    const keys = selection.keys && selection.expected
      ? Array.from(selection.expected, id => this.space.bytes(id)) : undefined
    return fenced(this.channel, keys, run)
  }

  // A scan's buffered rows belong to the connection and cache epoch that
  // produced them. Hold that identity through application decoding/delivery.
  scan<K extends boolean> (selection: op.Selection, keysOnly: K, agent?: PofValue,
                           signal?: AbortSignal, view = false) {
    signal?.throwIfAborted()
    this.channel.check()
    const transfer = new op.Transfer(this.space, selection, agent, false, keysOnly)
    if (selection.expected?.size === 0) return Promise.resolve({
      rows: transfer.rows, check: () => { this.channel.check(); signal?.throwIfAborted() }
    })
    return this.channel.execute(async (send, limit) => {
      const guard = this.channel.guard()
      const check = () => { guard(); signal?.throwIfAborted() }
      check()
      const rows = await transfer.run((command, mutation) => {
        check()
        return send(command, mutation)
      }, signal && view ? AbortSignal.any([signal, limit]) : limit)
      limit.throwIfAborted()
      check()
      return { rows, check }
    }, view ? undefined : signal)
  }

  page (spec: PageSpec, previous?: PageState, signal?: AbortSignal) {
    signal?.throwIfAborted()
    this.channel.check()
    previous?.check()
    return this.channel.execute(async (send, limit) => {
      previous?.check()
      const guard = this.channel.guard()
      const check = () => { guard(); limit.throwIfAborted() }
      check()
      const result = await send(pageCommand(this.space, spec, previous?.cookie))
      check()
      return { rows: result.rows, check, state: { check: guard, cookie: result.cookie } }
    }, signal)
  }

  private map<R> (rows: op.Row[], read: (frame: PofFrame) => R) {
    const result = new WireKeyMap<K, R>(this.space)
    for (const row of rows) result.setFromBytes(row.key, () => read(row.value))
    return result
  }

  async getAll<R> (keys: Iterable<K>, read: (frame: PofFrame) => R, signal?: AbortSignal) {
    return this.map(await this.rows(this.batch(keys).target, undefined, signal), read)
  }

  async setAll<R> (map: Map<K, R>, encode: (value: R) => Buffer, ttl?: number, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const delay = op.expiry(ttl)
    // Snapshot the pair sequence, then every key, before the first value encoder.
    const entries = Array.from(map, ([k, v]) => [k, v] as const)
    const batch = this.batch(entries.map(([k]) => k))
    if (!entries.length) return
    let bytes = batch.bytes
    const fields: [PofValue, PofValue][] = entries.map(([, item], i) => {
      const value = encode(item)
      bytes += value.length
      op.checkBudget(entries.length, bytes)
      const key = batch.keys[i]
      return delay ? [op.inline(key.frame), op.inline(value)] : [binary(key.routed), binary(value)]
    })
    if (!delay) return this.call(op.putAll(fields), true, signal, batch.keys.map(k => k.frame))
    // CacheProcessors.PutAllWithExpiry deliberately returns no result rows.
    const processor = op.record(493, { type: 'Map', value: fields }, op.millis(delay))
    await this.rows(batch.target, processor, signal, true)
  }

  async hasEntry (key: K, value: V, signal?: AbortSignal) {
    const target = this.batch([key]).target
    const expected = this.codec.serialize(value)
    const matches = await this.rows(target, undefined, signal)
    return matches.length === 1 && matches[0].value.toBuffer().equals(expected)
  }

  async putIfAbsent (key: K, value: V, ttl?: number, signal?: AbortSignal) {
    const delay = op.expiry(ttl)
    this.channel.check()
    signal?.throwIfAborted()
    const target = this.channel.keys.freeze(key)
    const agent = op.putIfAbsent(op.inline(this.codec.serialize(value)), delay)
    const bytes = await this.call(op.invoke(target.routed, agent, b => delay ? op.previousExpiring(b) : b), true, signal, [target.frame])
    return this.codec.deserialize(bytes) as V | null
  }

  async replace (key: K, value: V, signal?: AbortSignal) {
    this.channel.check()
    signal?.throwIfAborted()
    const target = this.channel.keys.freeze(key)
    const agent = op.record(479, op.inline(this.codec.serialize(value)))
    const bytes = await this.call(op.invoke(target.routed, agent, b => b), true, signal, [target.frame])
    return this.codec.deserialize(bytes) as V | null
  }

  async mapping (key: K, old: V, replacement: [] | [V], signal?: AbortSignal) {
    this.channel.check()
    signal?.throwIfAborted()
    const target = this.channel.keys.freeze(key)
    const before = op.inline(this.codec.serialize(old))
    // Require presence under the entry lock, including when matching null.
    const agent = replacement.length
      ? op.record(480, before, op.inline(this.codec.serialize(replacement[0])))
      : op.record(91, op.record(84), op.record(478, before))
    return this.call(op.invoke(target.routed, agent, b => op.conditional(b, !replacement.length)), true, signal, [target.frame])
  }

  async invoke<R> (key: K, processor: unknown, signal?: AbortSignal) {
    this.channel.check()
    signal?.throwIfAborted()
    const target = this.channel.keys.freeze(key)
    const bytes = this.codec.serializeControl('processor', processor)
    const plan = processorResultPlan('pof', bytes)
    const result = await this.call(op.invoke(target.routed, op.inline(bytes), b => b), true, signal, [target.frame])
    return processorResult<R | null>(this.codec, result, plan)
  }

  async invokeAll<R> (first: unknown, second?: unknown, signal?: AbortSignal) {
    const target = this.select(second === undefined ? Filters.always() : first as filter.Filter | Iterable<K>)
    const bytes = this.codec.serializeControl('processor', second === undefined ? first : second)
    const plan = processorResultPlan('pof', bytes)
    const rows = await this.rows(target, op.inline(bytes), signal)
    return this.map(rows, frame => processorResult<R>(this.codec, frame.toBuffer(), plan))
  }

  async aggregate (first: unknown, second?: unknown, signal?: AbortSignal) {
    const target = this.select(second === undefined ? Filters.always() : first as filter.Filter | Iterable<K>)
    const bytes = this.codec.serializeControl('aggregator', second === undefined ? first : second)
    const read = aggregateReader(this.codec, pofAggregatePlan(bytes), this.space, target.expected)
    const result = await this.call(op.aggregate(target.keys, target.selector, op.inline(bytes)), false, signal)
    return read(result.toBuffer())
  }

  async index (add: boolean, extractor: unknown, ordered = false, order?: util.Comparator, signal?: AbortSignal) {
    if (extractor instanceof BinaryQuantIndex && ordered) throw new TypeError('Cannot order a BinaryQuantIndex')
    if (typeof ordered !== 'boolean' || (!ordered && order !== undefined)) throw new TypeError('Invalid index order')
    const property = op.inline(this.codec.serializeControl('extractor', extractor))
    const comparator = order === undefined ? undefined : op.inline(this.codec.serializeControl('comparator', order))
    await this.call(op.index(add, property, ordered, comparator), true, signal)
  }
}
