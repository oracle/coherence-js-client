/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { Options, Session, TlsOptions } from './session'
import type { PofType } from './pof-context'
import type { NamedCache } from './named-cache-client'
import type { ExtendSession } from './internal/extend/session'

export type GrpcSessionOptions = Partial<Omit<Options, 'tls' | 'lock'>> & {
  transport?: 'grpc'
  tls?: Partial<TlsOptions>
  plaintext?: never
  signal?: never
}

/** Experimental direct connection to a dedicated loopback POF proxy. */
export interface ExtendSessionOptions {
  cacheProtocol?: never
  scope?: never
  tls?: never
  channelOptions?: never
  callOptions?: never
  readyTimeoutInMillis?: never
  transport: 'extend'
  address: string
  plaintext: true
  format: 'pof'
  pofTypes?: readonly PofType[]
  /** Positive budget including queueing, up to 10 seconds. */
  requestTimeoutInMillis?: number
  /** Cancellation during connection and channel negotiation only. */
  signal?: AbortSignal
}

export type SessionOptions = GrpcSessionOptions | ExtendSessionOptions
export type TransportSession = Session | ExtendSession

type SessionOperation = 'getCache' | 'getMap' | 'getQueue' | 'getDeque' | 'getTopic' | 'close'
export type TransportOperation = SessionOperation | keyof NamedCache<unknown, unknown> |
  'encoded.get' | 'encoded.set' | 'encoded.getAll' | 'encoded.setAll' | 'encoded.near' | 'setWithExpiry'

/** Local adapter support. Neither the operation list nor negotiation proves
 * storage readiness, serializer compatibility or deployment-specific fixes. */
export interface TransportCapabilities {
  readonly transport: 'grpc' | 'extend'
  readonly operations: readonly TransportOperation[]
  readonly deployment: 'unknown'
  readonly configuredCacheProtocol?: 'v0' | 'v1'
  readonly negotiated?: Readonly<{ messaging: number, cacheService: number, namedCache: number }>
}

export class UnsupportedOperationError extends Error {
  constructor (readonly operation: string) {
    super('Extend does not support ' + operation)
    this.name = 'UnsupportedOperationError'
  }
}

export const basicOperations: readonly TransportOperation[] = Object.freeze([
  'getCache', 'getMap', 'close', 'get', 'getOrDefault', 'has', 'set', 'delete',
  'release', 'encoded', 'encoded.get', 'encoded.set', 'on', 'active', 'released', 'destroyed', 'name'
])

export const grpcOperations: readonly TransportOperation[] = Object.freeze([
  ...basicOperations, 'getTopic', 'getQueue', 'getDeque', 'setWithExpiry',
  'getAll', 'setAll', 'encoded.getAll', 'encoded.setAll', 'encoded.near',
  'ready', 'size', 'empty', 'clear', 'destroy', 'truncate', 'hasEntry', 'hasValue',
  'setIfAbsent', 'replace', 'replaceMapping', 'removeMapping', 'forEach',
  'aggregate', 'continuousAggregation', 'invoke', 'invokeAll', 'addIndex', 'removeIndex',
  'addMapListener', 'removeMapListener', 'listenProjected', 'keys', 'entries', 'values',
  'entryPager', 'keyPager', 'valuePager', 'streamEntries', 'streamKeys', 'streamValues',
  'near', 'readBundler', 'view', 'keyView', 'projectedView', 'extractedView', 'writableView'
] as const)
