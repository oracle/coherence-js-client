/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
import {
  Aggregators, Extractors, Processors, Filters, event, Session, Options, NamedCache, NamedMap, SessionOptions, ExtendSession,
  VerifiedExtendQueue, QueueType, ExtendQueue, ExtendDeque,
  NamedTopic, Publisher, Subscriber, TransportSession, UnsupportedOperationError, UncertainMutationError, PofFrame
} from '../../lib'

const direct = { transport: 'extend', address: '127.0.0.1:18845', plaintext: true, format: 'pof' } as const

declare function expectPlaintext (enabled: boolean): void

async function example (options: SessionOptions) {
  const legacy: Session = new Session({ cacheProtocol: 'v1' })
  const defaults: Session = await Session.connect()
  const grpc: Session = await Session.connect({ transport: 'grpc', tls: { enabled: false } })
  const old: Session = await Session.connect(new Options())
  const extend: ExtendSession = await Session.connect(direct)
  const storageReady: boolean = await extend.getCache('available').ready
  const mapReady: Promise<boolean> = extend.getMap('available').ready
  void storageReady
  void mapReady
  const secure = { transport: 'extend', address: 'coherence:///localhost:7574/cluster', format: 'pof',
    tls: { serverName: 'proxy.example.com' }, proxy: 'SecureProxy', scope: 'tenant', reconnect: true } as const
  const routed = await Session.connect(secure)
  const cancel = new AbortController()
  const verifiedQueues: readonly VerifiedExtendQueue[] = [
    { name: 'jobs', type: QueueType.FIFO }, { name: 'urgent', type: QueueType.Deque, expiry: true }
  ]
  const queues = await Session.connect({ ...direct, verifiedQueues })
  const jobs: ExtendQueue<bigint> = await queues.getQueue<bigint>('jobs')
  const urgent: ExtendDeque<string> = await queues.getQueue<string>('urgent', QueueType.Deque)
  await urgent.offerHeadWithExpiry('today', 60000, { signal: cancel.signal })
  await jobs.offerTail(0n)
  // @ts-expect-error A FIFO queue has no head insertion.
  jobs.offerHead(42n)
  // @ts-expect-error Preserve the element type.
  urgent.offerTailWithExpiry(3n, 1000)
  const remoteJobs = await grpc.getQueue<string>('urgent')
  // @ts-expect-error Native expiry is separate from gRPC QueueService.
  remoteJobs.offerTailWithExpiry('today', 1000)
  // @ts-expect-error Only Extend sessions can reserve backing caches.
  Session.connect({ transport: 'grpc', verifiedQueues })
  // @ts-expect-error Paged queues cannot be declared as simple queues.
  Session.connect({ ...direct, verifiedQueues: [{ name: 'paged', type: QueueType.Paged }] })
  const topic: NamedTopic<bigint> = await extend.getTopic('orders', { signal: cancel.signal })
  const negotiated: number | undefined = extend.capabilities.negotiatedTopics?.topicService
  await topic.ensureSubscriberGroup('workers')
  const writer: Publisher<bigint> = await topic.createPublisher({ channel: 1 })
  const reader: Subscriber<bigint> = await topic.createSubscriber({ group: 'workers' })
  await writer.publish(9007199254740995n)
  // @ts-expect-error Payloads must match the topic's value type.
  await writer.publish('wrong type')
  const item = await reader.receive({ deadline: Date.now() + 1000 })
  if (item) await reader.commit(item)
  await topic.release()
  const handle = routed.getMap<string, bigint>('values')
  await handle.get('key', cancel.signal)
  await handle.set('key', 1n, undefined, cancel.signal)
  await handle.encoded().get('key', cancel.signal)
  const owner = new event.MapListener<string, bigint>({ priming: true })
  await handle.addMapListener(owner, 'key', false, cancel.signal)
  await handle.removeMapListener(owner, 'key')
  const front = await handle.near({ mode: 'present' })
  const resident: bigint | null = await front.get('key')
  const image = await handle.view(Filters.always())
  const matchValue: bigint | null | undefined = image.get('key')
  const derived = await handle.projectedView(Filters.always(), String)
  const label: string | null | undefined = derived.get('key')
  await Promise.all([front.close(), image.close(), derived.close()])
  await Session.connect({ ...direct, keyAssociation: key => key instanceof Uint8Array ? key[0] : null })
  // @ts-expect-error Extended key routing does not apply to gRPC.
  Session.connect({ transport: 'grpc', keyAssociation: () => 'tenant' })
  const pageKeys: string[] = await handle.keyPager(Filters.always(), 2).next(cancel.signal)
  const pageValues: bigint[] = await handle.valuePager(Filters.always(), 2).page(0)
  void pageKeys
  void pageValues
  const batch: Map<string, bigint> = await handle.getAll(['a'], cancel.signal)
  await handle.setAll(batch, 1000, cancel.signal)
  const frames: Map<string, PofFrame> = await handle.encoded().getAll(['a'], cancel.signal)
  await handle.encoded().setAll(frames, -1, cancel.signal)
  const sum: bigint | null = await handle.aggregate(Aggregators.longSum(Extractors.identity()))
  const match: boolean = await handle.replaceMapping('a', 1n, 2n, cancel.signal)
  await handle.invokeAll(['a'], Processors.extract(), cancel.signal)
  // @ts-expect-error Bulk operations preserve the cache key type.
  await handle.setAll(new Map([[3, 5n]]))
  const generation: number | undefined = routed.capabilities.generation
  const endpoint: string | undefined = routed.capabilities.endpoint
  // @ts-expect-error Opaque identities require TLS.
  Session.connect({ ...direct, identityToken: Buffer.of(1) })
  // @ts-expect-error Cannot disable verification on native TLS.
  Session.connect({ ...secure, tls: { serverName: 'host', rejectUnauthorized: false } })
  // @ts-expect-error Choose one socket security policy.
  Session.connect({ ...secure, plaintext: true })
  // @ts-expect-error gRPC cache calls still have their original signatures.
  grpc.getCache('values').get('key', cancel.signal)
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
  return { sessions, negotiated, resident, matchValue, label, sum, match, generation, endpoint, prior, current, raw, UnsupportedOperationError, UncertainMutationError }
}
