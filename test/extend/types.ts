/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
import {
  Session, Options, NamedCache, NamedMap, SessionOptions, ExtendSession,
  TransportSession, UnsupportedOperationError, UncertainMutationError, PofFrame
} from '../../lib'

const direct = { transport: 'extend', address: '127.0.0.1:18845', plaintext: true, format: 'pof' } as const

declare function expectPlaintext (enabled: true): void

async function example (options: SessionOptions) {
  const legacy: Session = new Session({ cacheProtocol: 'v1' })
  const defaults: Session = await Session.connect()
  const grpc: Session = await Session.connect({ transport: 'grpc', tls: { enabled: false } })
  const old: Session = await Session.connect(new Options())
  const extend: ExtendSession = await Session.connect(direct)
  const selected: TransportSession = await Session.connect(options)
  const cache: NamedCache<string, bigint> = selected.getCache<string, bigint>('counts')
  const map: NamedMap<string, bigint> = selected.getMap<string, bigint>('counts')
  const prior: bigint | null = await cache.set('a', 7n)
  const current: bigint | null = await map.getOrDefault('a', 0n)
  const raw: PofFrame | null = await cache.encoded().get('a')
  const sessions: TransportSession[] = [legacy, defaults, grpc, old, extend, selected]
  if (selected.transport === 'grpc') selected.channel.getConnectivityState(false)
  if (selected.transport === 'extend') {
    expectPlaintext(selected.options.plaintext)
    // @ts-expect-error No gRPC channel on Extend.
    selected.channel.getConnectivityState(false)
  }
  // @ts-expect-error Capabilities are read-only.
  selected.capabilities.operations.push('set')
  // @ts-expect-error Explicit acknowledgment of plaintext is required.
  Session.connect({ transport: 'extend', address: direct.address, format: 'pof' })
  // @ts-expect-error gRPC protocol selection conflicts with Extend.
  Session.connect({ ...direct, cacheProtocol: 'v1' })
  const conflict = { ...direct, tls: { enabled: true } }
  // @ts-expect-error Variables carrying TLS options cannot select plaintext Extend either.
  Session.connect(conflict)
  // @ts-expect-error No automatic transport fallback.
  Session.connect({ transport: 'auto' })
  // @ts-expect-error JSON is not supported in this profile.
  Session.connect({ ...direct, format: 'json' })
  // @ts-expect-error No Extend plaintext option on gRPC.
  Session.connect({ transport: 'grpc', plaintext: true })
  // @ts-expect-error No ambiguous implicit Extend choice.
  Session.connect({ address: direct.address, plaintext: true, format: 'pof' })
  // @ts-expect-error Typed map keys keep their type.
  map.get(0)
  return { sessions, prior, current, raw, UnsupportedOperationError, UncertainMutationError }
}
