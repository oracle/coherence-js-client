/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { Readable } from 'node:stream'
import { type CallOptions, type Deadline, Metadata, type ServiceError } from '@grpc/grpc-js'
import { BoolValue, BytesValue, Int32Value } from 'google-protobuf/google/protobuf/wrappers_pb'
import * as wire from '../grpc/messages_pb'
import type { KeySpace } from '../key-identity'
import type { Session } from '../session'
import { CacheChannel, cacheNS, complete } from './cache-channel'
import { CacheEvents } from './cache-events'
import { pack, type Payload, type Reply, unpack } from './protocol'
import { MAX_BUFFERED_BYTES, timeout } from './transport'

const common = 'coherence.common.v1.'
const wrappers = 'google.protobuf.'
const pairType = common + 'BinaryKeyAndValue'
type Pair = { key: Buffer, value: Buffer }
type Mapping = { getKey_asU8 (): Uint8Array, getValue_asU8 (): Uint8Array }
type Decoder<T> = (reply?: Reply) => T

const bytes = (value: Uint8Array) => pack(wrappers + 'BytesValue', { value })
const mapping = (r: Mapping) => ({ key: r.getKey_asU8(), value: r.getValue_asU8() })
const pair = (r: Mapping) => pack(pairType, mapping(r))
const key = (r: { getKey_asU8 (): Uint8Array }) => bytes(r.getKey_asU8())
const bool = (r?: Reply) => new BoolValue().setValue(unpack<{ value: boolean }>(wrappers + 'BoolValue', r?.message).value)
const binary = (r?: Reply) => new BytesValue().setValue(unpack<{ value: Buffer }>(wrappers + 'BytesValue', r?.message).value)
const noMessage = () => undefined

function entry (reply?: Reply): wire.Entry {
  const { key, value } = unpack<Pair>(pairType, reply?.message)
  if (!key.length) throw new Error('Missing CacheService entry key')
  return new wire.Entry().setKey(key).setValue(value)
}

function optional (reply?: Reply): wire.OptionalValue {
  const result = unpack<{ present: boolean, value: Buffer }>(common + 'OptionalValue', reply?.message)
  return new wire.OptionalValue().setPresent(result.present).setValue(result.value)
}

function query (request: wire.EntrySetRequest | wire.ValuesRequest | wire.KeySetRequest): Payload {
  const comparator = 'getComparator_asU8' in request && request.getComparator_asU8()
  return pack(cacheNS + 'QueryRequest', {
    filter: request.getFilter_asU8(), comparator: comparator && comparator.length ? comparator : undefined
  })
}

function execute (request: wire.InvokeAllRequest | wire.AggregateRequest): Payload {
  const filter = request.getFilter_asU8()
  const values = request.getKeysList_asU8()
  const keys = filter.length ? { filter } : { keys: { values } }
  const agent = 'getProcessor_asU8' in request ? request.getProcessor_asU8() : request.getAggregator_asU8()
  return pack(cacheNS + 'ExecuteRequest', { agent, keys })
}

function guardExpiry (request: wire.PutAllRequest | wire.PutIfAbsentRequest): void {
  // Neither protocol 1 nor a version label establishes #234/#235 support.
  if (request.getTtl() !== 0) throw new Error('Nonzero bulk or conditional expiry is unsupported on CacheService v1')
}

/** Buffer a paused reader independently. Never pause the shared response dispatcher. */
class Rows<T> extends Readable {
  readonly controller = new AbortController()
  private buffered = 0
  private readonly sizes = new WeakMap<object, number>()

  constructor (private readonly channel: CacheChannel, readonly deserialize: (data: Buffer) => T) {
    super({ objectMode: true })
  }

  override _read (): void { /* the subChannel pushes rows */ }

  add (row: T & object, size: number): void {
    if (this.destroyed) return
    if (this.readableLength >= 1024 || this.buffered + size > MAX_BUFFERED_BYTES) {
      throw new Error('CacheService response buffer limit exceeded')
    }
    this.buffered += size
    this.sizes.set(row, size)
    this.push(row)
    if (!this.readableLength) this.buffered = 0
  }

  override read (size?: number): T {
    const row = super.read(size)
    if (row) this.buffered = Math.max(0, this.buffered - (this.sizes.get(row) ?? 0))
    return row
  }

  getPeer () { return this.channel.peer() }
  getAuthContext () { return this.channel.authContext() }

  cancel (): void {
    this.controller.abort()
    this.destroy()
  }

  override _destroy (error: Error | null, done: (error?: Error | null) => void): void {
    this.controller.abort()
    done(error)
  }
}

/** Adapt the existing request factory to CacheService 1. No v0 RPC is made here. */
export class CacheClient {
  private data?: CacheChannel
  private closed = false
  private readonly privateCalls = new Set<CacheChannel>()
  private readonly destroying = new Set<CacheChannel>()

  constructor (private readonly session: Session, private readonly name: string, private readonly format: string,
               private readonly keys: KeySpace, private readonly destroyed: () => void) {}

  // Init and Ensure are part of the request budget. Do not first wait for
  // a separate channel connection and then start the deadline again.
  waitForReady (deadline: Deadline, ready: (error?: Error) => void): void {
    ready(+deadline <= Date.now() ? timeout('CacheService') : undefined)
  }

  events (): CacheEvents {
    return new CacheEvents(this.session, this.name, this.format)
  }

  private acquire (options: CallOptions, headers?: Metadata): CacheChannel {
    if (this.closed) throw new Error('Cache is closed')
    if (Number(options.deadline ?? Infinity) <= Date.now()) throw timeout('CacheService')
    if (headers) {
      const channel = new CacheChannel(this.session, this.name, this.format, options, headers)
      this.privateCalls.add(channel)
      return channel
    }
    if (!this.data || this.data.closed) {
      // The data stream can still see a remote destroy during listener repair.
      this.data = new CacheChannel(this.session, this.name, this.format, options, undefined, event => {
        if (event.type === 'Destroyed') this.destroyed()
      })
    }
    return this.data
  }

  close (): void {
    this.closed = true
    this.data?.close()
    for (const channel of this.privateCalls) channel.close()
    for (const channel of this.destroying) channel.withdrawDestroy()
  }

  private unary<R, T> (type: string, make: (request: R) => Payload | undefined, read: Decoder<T>) {
    return (request: R, _headers: Metadata, options: CallOptions, done: (error: ServiceError | null, result?: T) => void) => {
      const payload = make(request)
      this.acquire(options).execute(type, payload, options).then(read).then(
        value => done(null, value), error => done(error))
    }
  }

  readonly get = this.unary<wire.GetRequest, wire.OptionalValue>('Get', key, optional)
  readonly containsKey = this.unary('ContainsKey', key, bool)
  readonly containsEntry = this.unary('ContainsEntry', pair, bool)
  readonly containsValue = this.unary('ContainsValue', (r: wire.ContainsValueRequest) => bytes(r.getValue_asU8()), bool)
  readonly put = this.unary('Put', (r: wire.PutRequest) =>
    pack(cacheNS + 'PutRequest', { ...mapping(r), ttl: r.getTtl() }), binary)
  readonly putIfAbsent = this.unary('PutIfAbsent', (r: wire.PutIfAbsentRequest) => {
    guardExpiry(r)
    return pack(cacheNS + 'PutRequest', mapping(r))
  }, binary)
  readonly putAll = this.unary('PutAll', (r: wire.PutAllRequest) => {
    guardExpiry(r)
    return pack(cacheNS + 'PutAllRequest', { entries: r.getEntryList().map(mapping) })
  }, complete)
  readonly replace = this.unary('Replace', pair, binary)
  readonly replaceMapping = this.unary('ReplaceMapping', (r: wire.ReplaceMappingRequest) =>
    pack(cacheNS + 'ReplaceMappingRequest', {
      key: r.getKey_asU8(), previousValue: r.getPreviousvalue_asU8(), newValue: r.getNewvalue_asU8()
    }), bool)
  readonly remove = this.unary('Remove', key, binary)
  readonly removeMapping = this.unary('RemoveMapping', pair, bool)
  readonly clear = this.unary('Clear', noMessage, complete)
  readonly isEmpty = this.unary('IsEmpty', noMessage, bool)
  readonly isReady = this.unary('IsReady', noMessage, bool)
  readonly size = this.unary('Size', noMessage, reply =>
    new Int32Value().setValue(unpack<{ value: number }>(wrappers + 'Int32Value', reply?.message).value))
  readonly addIndex = this.unary('Index', (r: wire.AddIndexRequest) =>
    pack(cacheNS + 'IndexRequest', { add: true, extractor: r.getExtractor_asU8(),
      sorted: r.getSorted(), comparator: r.getComparator_asU8().length ? r.getComparator_asU8() : undefined }), complete)
  readonly removeIndex = this.unary('Index', (r: wire.RemoveIndexRequest) =>
    pack(cacheNS + 'IndexRequest', { add: false, extractor: r.getExtractor_asU8() }), complete)
  readonly aggregate = this.unary('Aggregate', execute, binary)

  invoke (r: wire.InvokeRequest, _headers: Metadata, options: CallOptions,
          done: (error: ServiceError | null, result?: BytesValue) => void): void {
    const key = r.getKey_asU8()
    const payload = pack(cacheNS + 'ExecuteRequest', { agent: r.getProcessor_asU8(), keys: { key } })
    this.acquire(options).execute('Invoke', payload, options).then(reply => {
      const row = entry(reply)
      if (this.keys.wireIdentity(key) !== this.keys.fromBytes(row.getKey_asU8())) {
        throw new Error('Unexpected CacheService Invoke key')
      }
      return new BytesValue().setValue(row.getValue_asU8())
    }).then(result => done(null, result), error => done(error))
  }

  readonly truncate = this.unary('Truncate', noMessage, complete)

  destroy (_r: wire.DestroyRequest, _headers: Metadata, options: CallOptions,
           done: (error: ServiceError | null) => void): void {
    // Destroyed can retire the handle before Complete. Keep this one request
    // alive independently until it gets its own terminal or the session closes.
    if (this.closed) throw new Error('Cache is closed')
    const channel = new CacheChannel(this.session, this.name, this.format, options)
    this.destroying.add(channel)
    channel.execute('Destroy', undefined, options).then(complete).finally(() => {
      this.destroying.delete(channel)
      channel.close()
    }).then(() => done(null), error => done(error))
  }

  private rows<T extends object> (type: string, payload: Payload, options: CallOptions,
                                  codec: { deserializeBinary (data: Uint8Array): T },
                                  decode: (reply: Reply, index: number) => T, headers?: Metadata) {
    const channel = this.acquire(options, headers)
    const rows = new Rows(channel, codec.deserializeBinary)
    let count = 0
    channel.execute(type, payload, options, rows.controller.signal, reply => {
      rows.add(decode(reply, count++), reply.message?.value.length ?? 0)
    }).then(() => rows.push(null), error => {
      // Preserve queued rows for an ordinary iterator. Local cancellation
      // already retired the iterator and deliberately drops late replies.
      if (!rows.destroyed) rows.emit('error', error)
    }).finally(() => {
      if (this.privateCalls.delete(channel)) channel.close()
    })
    return rows
  }

  getAll (request: wire.GetAllRequest, arg: Metadata | CallOptions, options?: CallOptions) {
    const headers = arg instanceof Metadata ? arg : undefined
    const message = pack(common + 'CollectionOfBytesValues', { values: request.getKeyList_asU8() })
    return this.rows('GetAll', message, arg instanceof Metadata ? options! : arg, wire.Entry, entry, headers)
  }

  invokeAll (request: wire.InvokeAllRequest, options: CallOptions) {
    return this.rows('Invoke', execute(request), options, wire.Entry, entry)
  }

  entrySet (request: wire.EntrySetRequest, options: CallOptions) {
    return this.rows('QueryEntries', query(request), options, wire.Entry, entry)
  }

  keySet (request: wire.KeySetRequest, options: CallOptions) {
    return this.rows('QueryKeys', query(request), options, BytesValue, binary)
  }

  values (request: wire.ValuesRequest, options: CallOptions) {
    return this.rows('QueryValues', query(request), options, BytesValue, binary)
  }

  nextKeySetPage (request: wire.PageRequest, options: CallOptions) {
    return this.rows('PageOfKeys', bytes(request.getCookie_asU8()), options, BytesValue, binary)
  }

  nextEntrySetPage (request: wire.PageRequest, options: CallOptions) {
    return this.rows('PageOfEntries', bytes(request.getCookie_asU8()), options, wire.EntryResult, (reply, index) => {
      const result = new wire.EntryResult()
      if (index === 0) return result.setCookie(binary(reply).getValue_asU8())
      const row = entry(reply)
      return result.setKey(row.getKey_asU8()).setValue(row.getValue_asU8())
    })
  }
}
