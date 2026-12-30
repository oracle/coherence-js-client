/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { Client, Metadata, type CallOptions, type ClientDuplexStream } from '@grpc/grpc-js'
import { loadSync, type PackageDefinition, type ServiceDefinition } from '@grpc/proto-loader'
import { join } from 'node:path'
import type { Session } from '../session'

const services = {
  CacheService: { name: 'coherence.cache.v1.NamedCache', target: 'cacheId' },
  QueueService: { name: 'coherence.concurrent.queue.v1.NamedQueue', target: 'queueId' },
  TopicService: { name: 'coherence.topic.v1.TopicService', target: 'proxyId' }
} as const

export type Protocol = keyof typeof services
export type Payload = { type_url: string, value: Buffer }
export type Reply = { target: number, type: string, message?: Payload }

export type Envelope = { id: string } & (
  { response: 'init', init: { protocolVersion: number } } |
  { response: 'message', message: Payload } |
  { response: 'error', error: { message: string, error?: Buffer } } |
  { response: 'complete' } |
  { response: 'heartbeat', heartbeat: { ack: boolean } }
)

let definitions: PackageDefinition | undefined

// Load once, and only on v1 use. Decimal strings avoid rounding int64 IDs,
// publisher identifiers, queue indices and topic pages in JavaScript.
export function bindings (): PackageDefinition {
  return definitions ??= loadSync([
    'proxy_service_v1', 'cache_service_messages_v1', 'queue_service_messages_v1', 'topic_service_messages_v1'
  ].map(name => join(__dirname, '../../proto/v1', name + '.proto')), {
    keepCase: true, longs: String, enums: String, oneofs: true, defaults: true
  })
}

function codec (name: string) {
  const definition = bindings()[name]
  if (definition?.format !== 'Protocol Buffer 3 DescriptorProto') {
    throw new Error('Unknown v1 message ' + name)
  }
  return definition
}

export function pack (name: string, fields: object): Payload {
  return { type_url: 'type.googleapis.com/' + name, value: codec(name).serialize(fields) }
}

export function unpack<T> (name: string, payload?: Payload): T {
  if (payload?.type_url !== 'type.googleapis.com/' + name) {
    throw new Error('Expected v1 payload ' + name + ', received ' + payload?.type_url)
  }
  return codec(name).deserialize(payload.value) as T
}

export function encode (protocol: Protocol, type: string, target?: number, message?: Payload): Payload {
  const service = services[protocol]
  // protobufjs silently encodes unknown enum strings as the zero value.
  const operations = bindings()[service.name + 'RequestType'].type as { value: { name: string, number: number }[] }
  if (!operations.value.some(entry => entry.number !== 0 && entry.name === type)) {
    throw new Error('Unknown ' + protocol + ' operation ' + type)
  }
  return pack(service.name + 'Request', { type, [service.target]: target, message })
}

export function decode (protocol: Protocol, payload: Payload): Reply {
  const service = services[protocol]
  const reply = unpack<{ type: string, message?: Payload, cacheId: number, queueId: number, proxyId: number }>(
    service.name + 'Response', payload)
  if (typeof reply.type !== 'string') throw new Error('Unknown ' + protocol + ' response type')
  return { type: reply.type, target: reply[service.target], message: reply.message }
}

export type SubChannel = ClientDuplexStream<object, Envelope>

export function openStream (session: Session, options: CallOptions, metadata = new Metadata()): SubChannel {
  const client = new Client(session.address, session.channelCredentials, session.clientOptions)
  const service = bindings()['coherence.proxy.v1.ProxyService'] as ServiceDefinition
  const method = service.subChannel
  // The session owns the underlying channel. Retire only this duplex call.
  return client.makeBidiStreamRequest(method.path, method.requestSerialize, method.responseDeserialize, metadata, options) as SubChannel
}
