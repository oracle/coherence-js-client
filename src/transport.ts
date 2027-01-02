/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { Options, Session, TlsOptions } from './session'
import type { PofType } from './pof-context'
import type { NamedCache } from './named-cache-client'
import type { QueueType } from './named-queue'
import type { ExtendSession } from './internal/extend/session'

export type GrpcSessionOptions = Partial<Omit<Options, 'tls' | 'lock'>> & {
  transport?: 'grpc'
  tls?: Partial<TlsOptions>
  plaintext?: never
  signal?: never
  verifiedQueues?: never
  keyAssociation?: never
  proxy?: never
  reconnect?: never
  subport?: never
  identityToken?: never
}

/** Proxy TLS policy. The logical certificate identity stays fixed across hops. */
export interface ExtendTlsOptions {
  serverName: string
  /** PEM roots. Omit to use Node's default roots. */
  ca?: string | Uint8Array
  /** PEM certificate chain and matching private key for mutual TLS. */
  cert?: string | Uint8Array
  key?: string | Uint8Array
}

/** A dedicated POF cache already configured as a simple Java queue. */
export interface VerifiedExtendQueue {
  readonly name: string
  readonly type: QueueType.FIFO | QueueType.Deque
  /** Opt in only after verifying QueueOffer v2 and expiry support on all owners. */
  readonly expiry?: boolean
}

interface ExtendOptions {
  /** Reserve these exact cache names for native queues in this session. */
  verifiedQueues?: readonly VerifiedExtendQueue[]
  cacheProtocol?: never
  channelOptions?: never
  callOptions?: never
  readyTimeoutInMillis?: never
  transport: 'extend'
  /** host:port or coherence:///host:port/cluster */
  address: string
  /** Multiplexed port for direct TCP only. */
  subport?: number
  /** Match the proxy's Java KeyAssociation. Null or undefined routes on the full key. */
  keyAssociation?: (key: unknown) => unknown
  proxy?: string
  scope?: string
  /** Allow subsequent calls and active subscriptions to reconnect. Defaults to false. */
  reconnect?: boolean
  format: 'pof'
  pofTypes?: readonly PofType[]
  /** Positive budget including queueing, up to 10 seconds. */
  requestTimeoutInMillis?: number
  /** Cancellation during initial connection and negotiation only. */
  signal?: AbortSignal
}

export type ExtendSessionOptions = ExtendOptions & (
  { plaintext: true, tls?: never, identityToken?: never } |
  { plaintext?: never, tls: ExtendTlsOptions, identityToken?: Uint8Array }
)

export class ExtendProxyNotFoundError extends Error {
  constructor () {
    super('Extend proxy service was not found')
    this.name = 'ExtendProxyNotFoundError'
  }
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
  /** Present only for a live native connection. */
  readonly generation?: number
  readonly endpoint?: string
  /** Available only while a separately negotiated native topic is live. */
  readonly negotiatedTopics?: Readonly<{ messaging: number, topicService: number, namedTopic: number }>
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

export const extendOperations: readonly TransportOperation[] = Object.freeze([
  ...basicOperations, 'getTopic', 'ready', 'size', 'empty', 'hasEntry', 'hasValue', 'clear', 'truncate', 'destroy',
  'getAll', 'setAll', 'encoded.getAll', 'encoded.setAll', 'setWithExpiry', 'setIfAbsent',
  'replace', 'replaceMapping', 'removeMapping', 'invoke', 'invokeAll', 'aggregate', 'addIndex', 'removeIndex',
  'entryPager', 'keyPager', 'valuePager', 'entries', 'keys', 'values', 'forEach', 'streamEntries', 'streamKeys', 'streamValues',
  'addMapListener', 'removeMapListener', 'listenProjected', 'near', 'encoded.near',
  'view', 'keyView', 'projectedView', 'extractedView', 'writableView'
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
