# JavaScript Client for Oracle Coherence

The JavaScript Client for Oracle Coherence lets Node applications access
caches, queues and topics in a Coherence cluster over gRPC. This source tree
also includes an [experimental native Extend connection for caches, simple queues and topics](#choosing-a-session-transport)
for a POF proxy over TLS or an explicit loopback connection.

### Features
* Familiar `Map`-like interface for manipulating entries
* [FIFO and paged queues](#queues), [deques](#double-ended-queues) and [topics](#topic-publishers) over gRPC v1 with JSON or [POF](#pof-messaging)
* [Native Extend FIFO queues and deques](#native-extend-queues) on dedicated POF caches
* [Native Extend Topics](#native-extend-topics) with POF, publisher channels, durable groups and manual commits
* [Near caches](#near-caches) for repeated single-key and bulk reads
* [Read-only Continuous Query Caches](#continuous-query-caches) for local reads of a filtered result
* Cluster-side querying, aggregation and [continuous aggregation](#continuous-aggregation) of map entries
* Cluster-side manipulation of map entries using `EntryProcessors`
* Registration of listeners to be notified of map mutations

### Requirements
* Coherence CE versions `22.06`, `14.1.2-0-0`, `25.03` or later (or equivalent non-open source editions) with a configured [gRPC Proxy](https://docs.oracle.com/en/middleware/standalone/coherence/14.1.1.2206/develop-remote-clients/using-coherence-grpc-server.html)
* Supported Node.js LTS lines are 22 (`22.12.0` or later), 24, and 26. Use the latest Node 26 LTS patch for new deployments. If your Node.js version is end of life, use an earlier client release that supports it.

### Usage

Before testing the library, you must ensure a Coherence cluster is available.  For local development, we recommend using the Coherence CE Docker image; it contains everything necessary for the client to operate correctly.

```bash
docker run -d -p 1408:1408 ghcr.io/oracle/coherence-ce:25.03.2
```

or to save some keystrokes/time, use the included npm script, `coh-up` to start a two-member Cluster with the gRPC port at 1408"
```bash
npm run coh-up
```

The default for `coh-up` and `coh-down` is `27.01-SNAPSHOT`. With the default registry and image name, `coh-up` builds a local test image from the Coherence CE artifacts published to Maven Central's snapshot repository.
To use a released Coherence version, set `COHERENCE_VERSION` when starting and stopping the cluster.
For example:
```bash
COHERENCE_VERSION=25.03.2 npm run coh-up
```

For more details on the image, see the [documentation](https://github.com/oracle/coherence/tree/master/prj/coherence-docker).

### Declare Your Dependency

To use the JavaScript Client for Oracle Coherence, simply declare it as a dependency in your
project's `package.json`:
```
...
"dependencies": {
    "@oracle/coherence": "^1.2",
},
...
```

### Compatibility with Java Types

See the [native POF guide](POF.md) for schema registration, JSON migration, framed values,
query and listener support, and the measured compatibility matrix. The numeric mappings
below apply to JSON.

The following table provides a listing of mappings between Java types and Javascript types when working with
Coherence `25.03` or later.  If using Coherence `22.06.x`, these types will be returned as Number.  It is recommended
using `25.03` if intentionally using `java.math.BigInteger` or `java.math.BigDecimal` as part of your application.

| Java Type            | JavascriptType                                                   |
|----------------------|------------------------------------------------------------------|
| java.math.BigInteger | BigInt (ECMA standard)                                           |
| java.math.BigDecimal | Decimal ([decimal.js](https://www.npmjs.com/package/decimal.js)) |

### JSON key identity

Use `new JsonIntegerKey(9007199254740993n)` for a bare JSON integer outside
the safe JavaScript `number` range. The key decoder returns this immutable
type for signed and unsigned 64-bit integer tokens outside that range.
Read its `.value` as a `bigint`. Use a `number` for safe integers.
A plain `bigint` still identifies a tagged Java BigInteger. JSON value
decoding is unchanged.

Numeric keys that would lose precision, negative zero and non-finite numbers
are rejected. For example, `9007199254740993` has already been rounded by
JavaScript before the client sees it. Supply the integer literal with the
`n` suffix to the constructor. Large integer keys use the existing full
filtered repair scan in continuous views.

`getAll` and `invokeAll` return maps that look up JSON keys by their serialized
content. A fresh `{ id: 1, tenant: 'east' }` finds the same entry as the original
object. Field order matters. String escapes and whitespace between tokens
can differ. The keys `true`, `1`, `'1'` and `1n` remain distinct.

`getAll` coalesces repeated JSON keys, including on a near reader.
`setAll`, explicit key lists for processors and aggregators, and key sets
in filters reject duplicate serialized keys before dispatch. JSON `setAll`
captures the ordered key bytes and value references before encoding values.
An encoder that edits the input map cannot redirect a later write. The client
can only check entries still present in the collection when the call starts.
Duplicate, unrequested or lossy rows reject a bulk result. A failed reply
does not populate the near cache. Rejecting a response cannot undo a
processor that ran on the server.

Use plain JSON data or a registered handler that round-trips every key
field. A key with an undefined property, a getter, an array hole or an
unpaired surrogate is rejected. Near readers apply the same checks as
direct reads. If the intended key is an ISO date string, pass
`date.toISOString()` explicitly. Ordinary JSON values are unaffected.

Keep the key serializer consistent across readers and writers. When
a proxy converts POF Integer 1 and Long 1 to JSON, both can arrive as the
same token `1`. The original width is then unavailable for listener routing
and local queries. Use POF throughout if keys depend on numeric width.

Reducer aggregations apply the same key checks before returning results, including
reducers inside priority, composite and grouped aggregations. Large bare integer
keys retain `JsonIntegerKey`; duplicate, unexpected or non-reproducible keys reject
the complete result. JSON reducer results retain their existing entry-array shape.
Group labels and ordinary result values keep their existing decoding behavior.
Java materializes reducer keys before building the result map. JSON objects with
the same fields in different orders compare equal there and can become one row.
Use entry/key queries when distinct serialized key representations must be retained.

### Examples

> NOTE: The following examples assume the Coherence container is running locally.
> You can start a container by running `npm run coh-up`.

#### Establishing a Session

A `Session` manages caches and messaging on a gRPC endpoint. It defaults to JSON.
Use `new Session({ format: 'pof' })` to opt into native Portable Object Format (POF).
An explicit format on `getCache(name, 'json')` or `getMap(name, 'pof')` overrides the session
default. The proxy must support that serializer. Matching the storage format can avoid server-side
conversion for some operations. Serialization errors fail the operation without retrying as JSON.

#### Choosing a session transport

Existing `new Session(options)` calls keep their gRPC behavior. The asynchronous
`Session.connect(options)` factory accepts a `SessionOptions` object and selects
one transport for the life of the session. Omit `transport` or specify
`transport: 'grpc'` for gRPC, with the same lazy connection, TLS, discovery,
JSON and cache protocol defaults as the constructor. Use `transport: 'extend'`
for the native POF cache profile. The example connects directly to a local
development proxy on port 18845.

```ts
import { Session } from '@oracle/coherence'

async function readScore() {
  const session = await Session.connect({
    transport: 'extend',
    address: '127.0.0.1:18845',
    plaintext: true,
    format: 'pof'
  })
  try {
    const cache = session.getCache<string, number>('scores')
    return await cache.getOrDefault('Ada', 0)
  } finally {
    await session.close()
  }
}
```

Use a separate session for each transport. A `TransportSession` accepts the
same `getCache<K, V>` and `getMap<K, V>` calls on either transport. In
TypeScript, check `session.transport` to narrow to the gRPC `Session` or
the `ExtendSession` type. An unsuccessful connection never switches provider.

See the [transport matrix and migration guide](TRANSPORTS.md) for tested
deployments, service versions and installed package checks.

**Extend routes and security**

Choose either `plaintext: true` for numeric loopback (`127.0.0.1` or `[::1]`)
or `tls` for a verified proxy connection. Use a direct `host:port` address,
optionally with a numeric `subport`, or use NameService discovery. Both paths
require `format: 'pof'` and a proxy with compatible [POF bindings](POF.md).
The following session uses mutual TLS and looks up `tenant:SecureProxy`.

```ts
import { readFileSync } from 'node:fs'
import { Session } from '@oracle/coherence'

async function readSecureScore() {
  const session = await Session.connect({
    transport: 'extend',
    format: 'pof',
    address: 'coherence:///directory.example.com:7574/Orders',
    scope: 'tenant',
    proxy: 'SecureProxy',
    tls: {
      serverName: 'proxy.example.com',
      ca: readFileSync('roots.pem'),
      cert: readFileSync('client.pem'),
      key: readFileSync('client.key')
    },
    reconnect: true
  })
  try {
    return await session.getCache<string, number>('scores').get('Ada', AbortSignal.timeout(2000))
  } finally {
    await session.close()
  }
}
```

* Discovery requires an explicit directory host, port, cluster and proxy name.
  The temporary NameService v1 connection uses cleartext on multiplexed
  subport 3. The cluster and lookup name are visible on the network. Use a
  trusted directory network. The client sends no certificate or identity
  token to the directory. A missing service raises `ExtendProxyNotFoundError`.
  Supply either a scoped proxy name or a separate scope and proxy.
* The proxy always uses the configured security policy. TLS verifies the
  certificate against the fixed `serverName` on every hop. Omit `ca` for
  Node's default trust roots. Supply both `cert` and `key` as PEM for mutual
  TLS. The native client ignores gRPC TLS environment settings.
* An optional TLS-only `identityToken` holds pre-serialized bytes for a
  configured Java identity asserter. The client copies them on open and
  uses them for the proxy connection and its channels. Check that your server
  authorizes the identity. Stock CE 26.10 rejected the tested Java Subject
  even with a trusted client certificate. Refusal ends that attempt.
* The proxy can redirect once with an ordered list of up to 32 addresses.
  Only a failed TCP dial advances the list. TLS failures, protocol errors
  and authorization refusals stop it. Plaintext stays on numeric loopback.
  A direct port ranges from 1 to 65535. A multiplexed endpoint requires a
  base port from 1 to 65534 and a subport from 1 to 65535.

**Cancellation and recovery**

`requestTimeoutInMillis` is a positive integer up to 10000 (the default).
The session runs one operation at a time with room for 16 waiters. A single
budget covers waiting, discovery, dialing, TLS, negotiation, cache channel
acquisition and the reply. The factory's `signal` controls initial connection
only. Native point reads, writes and invocations accept a final optional `AbortSignal`, including
`cache.set(key, value, undefined, signal)` and `cache.encoded().get(key, signal)`.
Closing the session cancels pending work and retires all handles.

By default, losing the cache connection closes the session. With `reconnect: true`,
a detected loss clears the negotiated capabilities and triggers
`SessionLifecycleEvent.DISCONNECTED`. A subsequent operation can discover a
new endpoint and open a new connection. Successful negotiation triggers
`SessionLifecycleEvent.RECONNECTED`. Unreleased handles acquire fresh cache
channels on first use. Old requests and queued operations from the lost
connection fail without replay. With active listeners or views, restoring
subscriptions can initiate that next connection even while the application
is idle. Other handles remain lazy.

**Capabilities.** Inspect `session.capabilities.operations` for the adapter's
local operation names. On gRPC, `configuredCacheProtocol` describes the selected
cache API. On Extend, `connect` waits for protocol negotiation and opens the
cache service. The `negotiated` object then reports Messaging 3, CacheService 1
and the selected NamedCache version (11 or 10). The client offers 11 through 10;
an omitted selection uses the offered current version. Every new connection,
including redirects and recovery, binds requests and events to its selection.
The first supported operation acquires the cache channel.
The active `endpoint`, `generation` and `negotiated` fields are present
only while the native connection is live. The generation starts at 1 and
increases on each successful reconnect.
The `deployment` field stays `'unknown'` because protocol versions cannot
establish storage readiness, patch level or application registrations.
Closed sessions report an empty operation list.

The native cache profile below was exercised with a stock CE 26.10 POF
proxy and POF storage. Configure the same POF type IDs and field layouts on
the client and server. Check deployment support for each processor, filter,
extractor and aggregator. Protocol negotiation alone cannot establish this.

| Extend operation | Behavior |
| --- | --- |
| `getCache`, `getMap` | One handle per exact, nonblank name per session. Only POF is supported. |
| `get`, `getOrDefault`, `has`, `hasEntry`, `getAll` | GetAll preserves absent versus mapped null. Only a missing key selects the default. `hasEntry` compares POF value bytes. |
| `size`, `empty`, `hasValue` | Remote size or contains-value request. |
| `set`, `delete`, `setAll` | Put and Remove request previous values in the same call. Both previous null and absence return null. Bulk writes can partially apply. |
| `encoded()` | `get`, `set`, `getAll` and `setAll` use owned `PofFrame` values and typed keys. A frame can contain POF null. |
| `setIfAbsent`, `replace`, `replaceMapping`, `removeMapping` | Server entry processors. A mapped null can be replaced by `setIfAbsent`. Conditional removal requires presence even for a null comparison. |
| `invoke`, `invokeAll`, `aggregate` | Supported [POF controls](test/pof/README.md#supported-controls). Processor result maps can omit keys. Use `bigint` for Long operands. |
| `addIndex`, `removeIndex` | Remote indexes with supported POF extractors and optional ordered index comparator. |
| `entries`, `keys`, `values`, `forEach`, `streamEntries`, `streamKeys`, `streamValues` | Bounded key-only or entry queries. Each iterator over an unfiltered collection starts a fresh transfer. Filtered collections materialize once. |
| `addMapListener`, `removeMapListener`, `listenProjected` | Key, all-entry, filtered and server-transformed events. A priming owner requests a current value for one key. |
| `near`, `encoded().near` | Independent bounded readers. Choose all-entry invalidation or present-key subscriptions. |
| `view`, `keyView`, `projectedView`, `extractedView`, `writableView` | Local continuous views with filtered repair reads. Writable views require a key-only predicate. |
| `clear`, `truncate`, `destroy` | Clear and truncate keep the handle usable. An acknowledged destroy retires it. A peer channel closure retires the affected handle as released. |
| `on`, `release`, `close` | Cache lifecycle notifications. Release retires all aliases and sends a one-way channel close if acquired. Reacquisition preserves data. Session close leaves other sessions usable. |

For `set`, `setAll` and `setIfAbsent`, supply whole milliseconds from 1
through 2147483647. Omit the TTL or use zero for the cache default. Use -1
for no expiry. Nonzero conditional and bulk TTLs require the stock expiry
processors. The [gRPC expiry rules](#choosing-the-cache-protocol) are unchanged.

Portable records with unread data belong to the session that decoded them.
Use `pof.withChanges` with that session or transfer a frame using `encoded()`
between compatible caches. For a Java `KeyAssociation`, supply a deterministic
`keyAssociation` function on the Extend session. It receives a decoded copy
of each key and must return the exact associated key with its POF type.
Returning null or undefined uses the full key. For example, with a registered
`OrderKey`, use `keyAssociation: k => k instanceof OrderKey ? k.tenant : null`.
The full key always identifies the entry. Bulk input keys must be distinct
on the wire. The client captures entry pairs and encodes keys before values.

**Native queries.** Each Query or filtered InvokeAll follows opaque transfer
cookies on one channel within one request budget. The client validates the
complete transfer before yielding results. The limits are 4096 replies, 64 KiB
per cookie, 16 MiB per frame, 128 MiB total response bodies and 1048576 rows.
A stream starts on first iteration. Pass `{ signal }` in its options to cancel.
`keys`, `streamKeys` and full view membership scans request only keys. Explicit
`forKeys` restrictions and dirty-key repairs retain bounded entry transfers:
stock servers can include absent candidates in a restricted keys-only result.
The client validates and discards those value frames without application value
decoding. Full key identity and mapped-null membership are preserved. Entry,
value and processor queries retain their distinct result shapes. Both view
subscription acknowledgements precede initial and repair scans on that channel.
The unfiltered collection interfaces support async iteration. Treat collection
results as read-only. Buffered rows, including materialized filtered collections,
remain bound to their original cache and connection. Release, destroy, a truncate
acknowledgement or notification, connection loss and caller cancellation stop
further delivery. A new operation may use a replacement connection; an old
iterator never resumes on it.

Ordering entries or values sorts the bounded result locally. Safe, inverse,
chained and extractor comparators support comparable scalar values and own
data fields. Strings use UTF-16 order. Equal ranks use ascending POF key bytes
in either direction. Key sets are unordered. Transfer cookies provide no
snapshot, durable cursor, offset or restart guarantee.

**Native subscriptions.** The map and cache aliases share registrations.
Use the same listener and an equivalent POF selector to remove a registration.
Full and lite owners can share a full event. An owner matching both a key and
a filter receives one callback for the original event. A server projection
uses a separate filter route. A single-key `new event.MapListener({ priming: true })`
uses a temporary connection with the same security policy for its initial
value. This preserves ordinary old values on the long-lived channel. A
prime is a refresh and can race concurrent writes.

Wait for the registration promise before depending on delivery. On a gap,
`ListenerLifecycleEvent.RESET` signals lost coverage. With reconnect enabled,
`ListenerLifecycleEvent.READY` follows acknowledgment of the surviving
registrations on that cache. Session `RECONNECTED` indicates only a new
physical connection. [Local readers and views](VIEWS.md) discard untrusted
state. Use `await view.whenReady()` for a rebuilt image. Neither missed
events nor uncertain writes are replayed.

`await cache.ready` asks the current cache channel for storage readiness on
NamedCache 11. `false` is a successful not-ready observation; transport failures
reject the promise. NamedCache 10 rejects readiness locally with
`UnsupportedOperationError` while ordinary cache operations remain available.
Readiness is a fresh observation, not a promise that the next operation will
succeed or proof of listener coverage, application types or deployment fixes.
It does not enable queue readiness. Stock CE 14.1.1-0-29 was verified at v10;
14.1.2-0-10 and 26.10 were verified at v11 with and without storage.

Native [numbered pagers](#server-offset-pages) use the bounded POF profile below.
Continuous aggregation and paged queues remain unsupported on Extend and fail locally.
A lost or malformed reply retires the connection. A dispatched mutation
without confirmation rejects with `UncertainMutationError`, even when
canceled locally. Earlier fragments can already have changed storage. Check
current state before deciding whether another write is appropriate. The
client never replays a mutation. See the [stock Java exchange](test/extend/README.md).

#### Choosing the cache protocol

Ordinary caches and maps default to gRPC v0. To use gRPC v1 for every
cache and map on a session, select `cacheProtocol: 'v1'` when opening it.

```js
const { Session } = require('@oracle/coherence')
const session = new Session({ cacheProtocol: 'v1', format: 'pof' })
try {
  const scores = session.getCache('scores')
  await scores.set('Ada', 42)
  console.log(await scores.get('Ada'))
} finally {
  await session.close()
}
```

Use `cacheProtocol: 'v0'` or omit the option for a v0 deployment. Both
protocols support JSON and POF. A v1 session requires CacheService protocol 1.
Negotiation errors reach the caller. The client never switches protocols
automatically or replays a write after losing a response. Check the stored
state before retrying an operation with an uncertain outcome.

For v1 POF bulk writes containing Binary or byte-array keys to Java storage,
use a server containing the [Java #255 fix](https://github.com/oracle/coherence/issues/255).
Affected servers can acknowledge writes that change keys or store null values.
The [strict bulk regressions](test/pof/README.md#cacheservice-protocol-1) qualify
the deployed server without changing the client write path.

On both gRPC cache protocols, `setAll(map, ttl?)` and
`encoded().setAll(map, ttl?)` accept an omitted TTL, `undefined` or zero for
the cache default. Other arguments, including positive expiry and `-1`,
reject with `TypeError` before serialization, readiness or near-cache
invalidation. TypeScript declares the optional parameter as `0`.
Native Extend has its own [bulk expiry support](#choosing-a-session-transport).

On v1, use `set(key, value, ttl)` for single-entry expiry. Supply zero or
omit the TTL for `setIfAbsent`. The client rejects nonzero conditional and
bulk expiry, including `-1`, because negotiating version 1 cannot establish
that a deployment includes the fixes for
[bulk expiry](https://github.com/oracle/coherence/issues/234) and
[conditional expiry](https://github.com/oracle/coherence/issues/235).
The v0 conditional expiry path is unchanged.

V1 multiplexes requests on a cache stream and restores listener registrations
on a separate stream. Closing a query retires that request. A paused iterator
can buffer up to 1,024 rows or 16 MiB. Exceeding either bound fails that
query. Each stream allows up to 256 outstanding requests and 16 MiB of queued
requests and buffered unary results. Close iterators promptly on early exit.

#### POF cache values

POF supports single and bulk reads and writes, previous values, key listeners and selected query controls.
Use JavaScript `number` for signed 32-bit integers, `bigint` for signed 64-bit integers,
and fractional numbers for doubles. Use `new pof.Float64(1)` when a whole number must be a
Double. The [POF value guide](POF.md#values-and-keys) covers explicit widths, lists, maps,
`Buffer` (Binary), typed arrays, calendar values, decimals and indexed records.

Use `cache.encoded()` to exchange framed POF values. Keys still use the session's typed
bindings. A `PofFrame` owns its bytes and checks a complete POF root without constructing
application objects. An ordinary `Buffer` passed to `cache.set` remains Binary.

```js
const { PofFrame } = require('@oracle/coherence')
const scores = session.getCache('scores', 'pof')
const frames = scores.encoded()
const previous = await frames.set('Ada', new PofFrame(Buffer.from('154101', 'hex'))) // Integer 1
const current = await frames.get('Ada')
if (current !== null) console.log(current.toBuffer()) // independent copy
```

A miss returns `null`. A framed POF null (`1564`) remains a frame. `set` returns the previous frame
or `null` for an empty response. `getAll` omits missing keys and `setAll` takes a Map of frames.
To cache reads locally, open a separate handle with `await frames.near({ maxBytes: 65536 })`.
See [encoded near caching](POF.md#encoded-near-caching) for invalidation and ownership.
Access requires POF format. The server can still convert values for a different storage serializer.
See the [split-member checks](test/pof/README.md#measuring-binary-pass-through).

On a POF cache of Integer scores, use the identity extractor to count
scores above 10 and retrieve them in ascending order.

```js
const { Aggregators, Extractors, Filters, SafeComparator } = require('@oracle/coherence')
const high = Filters.greater(Extractors.identity(), 10)
const count = await scores.aggregate(high, Aggregators.count())
const values = await scores.values(high, new SafeComparator())
```

### POF messaging

Queues, deques and topics use the session format. gRPC defaults to JSON.
Native Extend requires POF.
Choose `format: 'pof'` when creating the session. A cache-specific format
override affects only that cache. Messaging never retries with another format.

```js
import { Session } from '@oracle/coherence'

const session = new Session({ format: 'pof' })
try {
  const jobs = await session.getQueue('job-ids')
  const offer = await jobs.offerTail(9007199254740993n) // Java Long
  if (offer.succeeded) console.log(offer.index)
} finally {
  await session.close()
}
```

Use the [typed POF values](POF.md#values-and-keys) supported by your proxy
and storage service. For example, `1` and `1n` send Java Integer and Long,
respectively. Strings, including `''`, and booleans retain their types.
A `Buffer` represents Binary. The cache-only `encoded()` API does not apply
to messages. For [registered records](POF.md#register-a-type-and-read-it-two-ways),
supply matching `pofTypes` on each session and configure Java with compatible
type IDs and field indexes. When an older evolvable reader edits a newer
record, send the same decoded instance to retain unread fields.

The client encodes an entire batch before dispatch. A local encoding error
sends nothing. Check the acknowledgement for errors from the service, which
can accept only part of a batch. A failed decode on a queue poll can occur
after removal. Use a peek to check compatibility before consuming. A failed
topic decode closes that subscriber without committing the batch. Rejoin
the durable group with the correct registrations to recover uncommitted
messages.

### Queues

For Extend see [Native Extend queues](#native-extend-queues).
On gRPC use `await session.getQueue(name)` for FIFO or pass `QueueType.Paged` for a
paged queue. Use `await session.getDeque(name)` for a double-ended queue.
All three require a proxy with gRPC v1 QueueService regardless of the session’s
cache protocol. Per-offer expiry is unsupported.

```js
import { Session, QueueType } from '@oracle/coherence'
const session = new Session()
try {
  const jobs = await session.getQueue('jobs', QueueType.Paged)
  jobs.once('destroyed', queue => console.log(queue.name, 'destroyed'))
  const result = await jobs.offerTail('build', { signal: AbortSignal.timeout(5000) })
  if (result.succeeded) {
    console.log('Accepted at', result.index)
    console.log('Next', await jobs.peekHead())
    console.log('Removed', await jobs.pollHead())
  } else {
    console.log('Offer declined', result.reason)
  }
  await jobs.release()
} finally {
  await session.close()
}
```

- `peekHead()` and `pollHead()` return immediately with `null` when empty.
  A top-level null, undefined or a value that serializes to JSON null is
  rejected before sending. Values such as `false`, `0` and `''` round-trip.
  Use `size()`, `isEmpty()`, `isReady()` and `clear()` for queue management.
- An accepted offer includes an exact `bigint` index, possibly zero. A negative
  acknowledgement returns `succeeded: false`. The Java queue's failed-insertion
  sentinel (`Long.MIN_VALUE`) maps to `capacity`. Other negative acknowledgements
  map to `rejected`. The protocol supplies no remaining capacity count.
- Pass `{ signal, deadline }` as the last argument of a remote operation,
  including `getQueue(name, QueueType.FIFO, options)`. Both fields are optional.
  A deadline is a Date or an absolute Unix time in milliseconds. Transport
  errors, timeouts and cancellation reject the promise. An operation already
  sent may have taken effect, including a destructive poll. The client never
  replays it. Check application state before deciding whether to retry.
- A session shares a live handle by scope and name. Use the same kind and
  value type for every caller. `release()` retires it for all local callers
  and preserves the data. `destroy()` removes the remote queue and waits for
  its own acknowledgement, even if the `destroyed` event arrives earlier.
  Use `on`, `once` or `off` with `released`, `destroyed` and `truncated`.
  The callback receives the handle. A truncate notification leaves it active.
- After destruction, stream loss or an interrupted destroy, call
  `getQueue` again to acquire a new handle. A peer destroy can leave an old
  proxy ID bound to the name. New acquisitions use a fresh stream while
  sibling handles and pending calls finish on the original one. A lost
  stream retires all its handles. Closing the session closes every stream.

#### Double-ended queues

`await session.getDeque(name, options)` and
`await session.getQueue(name, QueueType.Deque, options)` share a
`NamedDeque<V>` in the same session and scope. It supports all queue methods
plus `offerHead`, `peekTail` and `pollTail`. Requesting a different kind for
a live name fails and leaves the original handle usable.

This example assumes an empty deque and a single caller.

```js
import { Session } from '@oracle/coherence'

const session = new Session()
try {
  const jobs = await session.getDeque('work')
  const normal = await jobs.offerTail('normal')
  if (!normal.succeeded) throw new Error(normal.reason)
  const urgent = await jobs.offerHead('urgent')
  if (!urgent.succeeded) throw new Error(urgent.reason)
  console.log(await jobs.peekTail()) // 'normal', still in the deque
  console.log(await jobs.pollHead()) // 'urgent'
  console.log(await jobs.pollTail()) // 'normal'
  console.log(await jobs.pollTail()) // null
  await jobs.release()
} finally {
  await session.close()
}
```

Each successful `offerHead` puts its value before the current first item.
Await each operation when order matters. A peek reserves nothing, so another
reader may take that item before a poll. Both ends use the same null, capacity,
deadline and cancellation rules. A lost reply can leave an offer or poll
applied on the server. Check the outcome before issuing another mutation.

`release()` preserves remote data. After a `destroyed` event or stream loss,
use `getDeque` again for a new handle. A peer destroy moves new acquisitions
to a fresh stream and leaves other active queues on their original stream.

### Native Extend queues

A native Extend session can access Java `SimpleNamedMapQueue` and
`SimpleNamedMapDeque` through NamedCache 10–11. Use a dedicated distributed
POF cache for each name. Provision it in Java first, with the same name
for the queue and its backing cache. Verify the ordered queue index and
system POF processors on the proxy and all eligible storage members.
The [Java exchange](test/extend/queues/QueuePeer.java) shows the setup
tested with CE 26.10.

Declare the exact names and kinds when opening the session. This example
assumes a loopback proxy and a deployment verified for per-offer expiry.

```js
import { Session, QueueType } from '@oracle/coherence'

const session = await Session.connect({
  transport: 'extend', address: '127.0.0.1:18845', plaintext: true, format: 'pof',
  verifiedQueues: [
    { name: 'jobs', type: QueueType.FIFO },
    { name: 'priority', type: QueueType.Deque, expiry: true }
  ]
})
try {
  const jobs = await session.getQueue('jobs')
  const result = await jobs.offerTail(9007199254740993n)
  if (result.succeeded) console.log(result.index)
  const priority = await session.getDeque('priority')
  await priority.offerHeadWithExpiry('urgent', 60000)
  console.log(await priority.pollTail())
} finally {
  await session.close()
}
```

- The session reserves each declared name against ordinary cache and map
  access. It rejects an undeclared name or mismatched kind locally. Opening
  a queue ensures the cache (which can create an empty cache), checks for
  an explicit simple index result, then peeks without removing anything.
  It never installs an index. The check cannot establish the intended kind
  or element type, so all users must agree on those.
- Use the same offer, peek and poll methods as on gRPC. Poll and peek can
  return `null` for empty. Elements must be non-null. Accepted indexes are
  signed `bigint` values including zero and negative values. A refused offer
  returns `succeeded: false` with reason `capacity` or `rejected`. No retry
  occurs. `size()` and `isEmpty()` describe the backing entries. `clear()`
  removes them. External truncate leaves the handle usable.
- `offerTailWithExpiry(value, ms, options)` and the deque's
  `offerHeadWithExpiry` require `expiry: true` for nonzero TTLs. Enable
  this only after verifying QueueOffer v2 and expiry on every owner. Use
  1 through 2147483647 whole milliseconds, 0 for the cache default or
  -1 for no expiry. On CE 26.10 a peek can briefly return `null` as the
  indexed head expires even with another live entry.
- Local aliases share one dedicated connection. `release()` retires all of
  them and preserves the data. `destroy()` destroys the backing cache by
  name and requires its own service acknowledgment. Reprovision the index
  before reopening a destroyed queue. After connection loss, acquire a new
  handle explicitly even with session reconnect enabled.
- A signal or absolute deadline covers waiting and the request. A dispatched
  mutation with a lost acknowledgment rejects with `UncertainMutationError`.
  A poll can also remove an element before application decoding fails.
  Reconcile the outcome before sending another mutation.
- Native `isReady()` and paged queues are unsupported. Paged queues require
  additional backing caches and processors. There is no implicit mapping to
  gRPC QueueService or support for other Concurrent services such as locks
  and semaphores.

### Native Extend Topics

On an explicit Extend session, use the same `NamedTopic`, `Publisher` and
`Subscriber` interfaces with POF. The following example assumes a local
POF proxy with Topics enabled and a new durable group.

```js
import { Session } from '@oracle/coherence'

const session = await Session.connect({
  transport: 'extend', format: 'pof', address: '127.0.0.1:10001', plaintext: true
})
try {
  const topic = await session.getTopic('orders')
  await topic.ensureSubscriberGroup('dispatch')
  const publisher = await topic.createPublisher({ channel: 0 })
  const result = await publisher.publish(9007199254740993n)
  if (!result.successful) throw new Error('Check publication outcome')
  await publisher.close()
  const reader = await topic.createSubscriber({ group: 'dispatch' })
  const row = await reader.receive({ signal: AbortSignal.timeout(5000) })
  if (row) {
    console.log(row.value, row.channel, row.position)
    const commit = await reader.commit(row)
    if (!commit.successful) throw new Error(commit.status)
  }
  await topic.release()
} finally {
  await session.close()
}
```

- The [stock CE 26.10 test](test/extend/README.md#topics) negotiates
  Messaging 3, TopicService 1 and NamedTopic 1 on a separate connection
  per topic, publisher and subscriber. Each uses the session's route and
  security settings. A proxy can reject Topics while caches remain usable.
  `session.capabilities.negotiatedTopics` reports these versions while the
  session owns a live topic. No provider or format fallback occurs.
- Choose a channel at creation or per publish. Confirmed positions are
  channel-specific. A full or retry response can leave an unreported
  suffix. An invalid result, including a missing or inconsistent position,
  cannot confirm a batch. The client never splits or resends it.
  Send at most 65,536 non-null values, within the publisher's
  `maxBatchSize` and the 16 MiB frame limit.
- Create durable groups before publishing. Omit `group` for an anonymous
  subscriber. Use `completeOnEmpty: true` for a single poll. Otherwise
  the client polls again only after a confirmed empty reply. Request up
  to 65,536 values per receive. The session request timeout bounds each
  operation, including queueing and empty polls. A signal or absolute
  deadline can shorten that budget.
- Commit the original element on the subscriber that received it. Losing
  ownership or a connector disconnect revokes earlier receipts even if the
  same channel returns on the same socket. Process in channel order and
  expect redelivery of uncommitted messages. The simple subscriber supports
  explicit heartbeats and assignment checks. Seek, peek, head and tail
  queries, filters and transforms are outside this profile.
- Reopen a lost child explicitly on a live topic. If the topic itself is
  retired, call `getTopic` again. Cache reconnect never transfers topic
  calls or receipts. A dispatched publish or commit with no reliable
  confirmation raises `UncertainMutationError`. Reconcile before taking
  further action. `release()` closes the local topic and all its children.
  A destroy notification can arrive before the destroy request finishes.

### Topic publishers

For gRPC, use `session.getTopic(name)` with a proxy that supports gRPC v1 TopicService.
The Java interoperability tests cover CE 15.1.1-0-6, 26.1, 26.10 and
27.01-SNAPSHOT. CE 14.1.2-0-10 rejects topic negotiation with
`FAILED_PRECONDITION`. Caches and queues remain usable on that session.
Use [a durable subscriber group](#topic-subscribers) before publishing
if subscribers must read these messages later.

```js
import { Session } from '@oracle/coherence'

const session = new Session()
try {
  const topic = await session.getTopic('orders')
  const publisher = await topic.createPublisher({ channel: 0 })
  try {
    const result = await publisher.publishBatch(['placed', 'shipped'], {
      signal: AbortSignal.timeout(5000)
    })
    for (const [index, row] of result.statuses.entries()) {
      if (row.status === 'accepted') {
        console.log(index, result.channel, row.position.page, row.position.offset)
      } else {
        console.warn(index, row.status, row.message)
      }
    }
    if (!result.successful) console.warn('Check delivery', result.topicFull, result.remainingCapacity)
  } finally {
    await publisher.close()
  }
  await topic.release()
} finally {
  await session.close()
}
```

- `publish(value)` and `publishBatch(values)` resolve to a `PublishResult`.
  One publisher sends calls serially. All values in a batch use one channel.
  The default is channel 0. Override it at creation or per call with
  `{ channel }` in the range 0 through `publisher.channelCount - 1`.
  Ordering applies within a channel. Different channels can advance independently.
  The publisher ID and position page are exact `bigint` values.
- Check `successful` before relying on the entire batch. It requires one
  confirmed position for every input and no full-topic response. A partial
  result preserves each input's slot, including any server error or unreported
  suffix. `acceptedCount` is the server's count, which can include error slots.
  `confirmedCount` counts positions. `topicFull` and `remainingCapacity`
  report backpressure. An unreported value has no confirmed outcome.
- Send 1 to 65,536 non-null values per batch. The gRPC publisher admits up
  to 256 outstanding calls and 16 MiB of encoded payloads, subject to
  transport limits. `maxBatchSize` is the server's byte-size hint.
  The client never splits or retries a batch. Cancellation, a deadline,
  stream loss or an invalid response rejects the call. A dispatched publish
  may already have taken effect. Reconcile uncertain deliveries before retrying.
  Pass `signal` or an absolute `deadline` as for queues. Time spent waiting
  behind earlier calls counts toward the deadline.
- A session shares a live topic by scope and name. Use the same value type
  for every caller. Each publisher has its own stream. `publisher.close()`
  drains prior calls and closes that publisher. `topic.release()` closes the
  shared handle and its children locally. `topic.destroy()` removes the remote
  topic and waits for its own acknowledgement. Listen for `released` and
  `destroyed` with `on`, `once` or `off`. After stream loss, explicitly
  acquire a new handle or publisher.

### Topic subscribers

Subscribers use the same TopicService as publishers. Create a durable
group **before** publishing. Each group has independent progress. Members of
a group share its channels. An anonymous subscriber (no `group` option)
receives new messages while connected and has no durable group to rejoin.

```js
import { Session } from '@oracle/coherence'

const session = new Session()
try {
  const topic = await session.getTopic('orders')
  const group = 'fulfillment'
  await topic.ensureSubscriberGroup(group)
  const reader = await topic.createSubscriber({ group })
  try {
    const row = await reader.receive({ signal: AbortSignal.timeout(30000) })
    if (row) {
      // Finish application processing before committing.
      console.log(row.value, row.channel, row.position.page, row.position.offset)
      const result = await reader.commit(row)
      if (!result.successful) throw new Error(result.error ?? result.status)
    }
  } finally {
    await reader.close()
  }
  console.log('Remaining', await topic.getRemainingMessages(group))
  await topic.release()
} finally {
  await session.close()
}
```

- `receive()` waits for one element. `receiveBatch(maxMessages)` waits for up
  to a positive signed 32-bit count on gRPC and can return a smaller batch spanning
  channels. Set `completeOnEmpty: true` when creating the subscriber to poll.
  Empty polls return `null` or `[]`. Blocking reads recheck confirmed emptiness
  under one deadline. Values such as `false`, `0` and `''` are deliveries.
- Reads consume messages without committing. Pass the **original element**
  to its own subscriber's `commit`. The commit advances through that position
  on that channel, so finish processing all earlier messages on the channel
  first. For a batch, track progress separately per channel. The position
  contains an exact `bigint` page and numeric offset. The timestamp is a
  JavaScript `Date`.
- Inspect `successful`, `status`, optional `error`, `position` and `head`.
  Only matching `Committed` and `AlreadyCommitted` responses without errors
  confirm progress. `Unowned`, `Rejected` and `NothingToCommit` do not.
  An interrupted commit can have taken effect even if the promise rejects.
  The client never replays it. Allow for redelivery and make processing
  idempotent.
- `getOwnedChannels()` returns a snapshot. Assignments can change as group
  members join and leave. Use `heartbeat()` for an explicit heartbeat.
  Concurrent receives run serially. Pass optional `signal` and absolute
  `deadline` as for publishers. Cancelling a queued receive leaves the active
  read alone. An interrupted active receive retires its private stream.
  Rejoin explicitly with `topic.createSubscriber({ group })` to receive
  uncommitted messages. A new member must commit its own deliveries.
- `reader.close()` interrupts a blocked read and leaves the group intact.
  `topic.release()` retires local handles. List durable groups with
  `topic.getSubscriberGroups()`. Only use `topic.destroySubscriberGroup(group)`
  when all members can discard that group's retained progress. Other groups
  and publishers remain usable. `topic.destroy()` destroys the entire topic.

### Reusing arrays when building filters and controls

You can reuse an input array after constructing an `AllFilter`, `AnyFilter`,
chained or multi extractor, or composite aggregator. Each keeps a shallow
copy of the list in its original order. Extractor, method and script
argument lists follow the same rule.

For example, replacing a predicate in the original array leaves an existing
conditional write's guard unchanged. The child controls and argument values
themselves are shared. Finish configuring them before composing a control.

### Range filters

`Filters.between('age', 17, 21)` and `new filter.BetweenFilter('age', 17, 21)`
include both endpoints. Each omitted flag defaults to `true`. The direct
constructor previously excluded omitted bounds. To keep the old open interval,
pass `false, false`. For ages 17 through 20, pass `true, false`.

Use `bigint` bounds for POF Long fields, for example
`Filters.between('balance', 42n, 100n)`.

### Ordering query results

JSON and POF support natural order, property extraction, reversal and tie breakers.
For example, sort by ascending balance, then descending owner within a balance.

```js
const { ChainedComparator, ExtractorComparator, InverseComparator } = require('@oracle/coherence')
const order = new ChainedComparator([
  new ExtractorComparator('balance'),
  new InverseComparator(new ExtractorComparator('owner'))
])
const rows = await accounts.entries(Filters.always(), order)
```

`new SafeComparator(false)` places nulls last in natural order. Pass a delegate
as the first argument to wrap another ordering. The proxy sorts the results.
Use a proxy with [the Java sorting fix](https://github.com/oracle/coherence/issues/228)
for object properties and numeric ordering. Older proxies can compare serialized
bytes, omit ties or reject property access.

### Ordered indexes

For range filters, use `await accounts.addIndex(Extractors.extract('owner'), true)`
to index the extracted owner names in natural order. An optional third argument,
such as `new SafeComparator()`, compares those names directly. A comparator that
extracts `owner` again would try to read that property from each string.
Specify a result comparator separately when you need sorted query results.

### Streaming query results

Use `streamKeys`, `streamEntries` or `streamValues` to read rows as they arrive.
Each method accepts an optional filter (all entries by default) and an options
object. Entries and values accept a server-side comparator. All three accept
an `AbortSignal`.

```js
const options = { comparator: new SafeComparator(), signal: AbortSignal.timeout(5000) }
for await (const score of scores.streamValues(high, options)) {
  console.log(score) // Two keys with the same score produce two rows.
}
```

The first read starts one RPC. The iterator uses the gRPC readable's bounded
buffer. Ordinary queries preserve the order and multiplicity of the rows the proxy sends.
A terminal RPC error rejects iteration after earlier rows. Only normal
exhaustion confirms success. Use `break` to stop early or abort the signal
to cancel a pending read. The session request deadline includes connection
readiness. There is no automatic replay.

Apply `predicate.forKeys(new Set(keys))` last to restrict matches to specific
keys. The client checks each reported key against the encoded selection before
decoding the value. A duplicate or unrequested key fails the query. Earlier
streamed rows remain delivered, and missing or nonmatching keys need no row.
Restricted value queries read entries so equal values under different keys
can still produce separate streamed rows. Key sets, partition restrictions
and association filters cannot serve as entry guards on writes.

### Closing queries and paging

Unfiltered `keys()`, `entries()` and `values()` return reusable paged collections.
Each `for await` loop opens an independent iterator. Use `iterator({ signal })`
to cancel a blocked read. The first `next()` starts the request deadline, which
covers readiness and all subsequent pages. A slow consumer can exhaust it.

```js
const entries = await scores.entries()
const rows = entries.iterator({ signal: AbortSignal.timeout(5000) })
try {
  const first = await rows.next()
  if (!first.done) console.log(first.value.key)
} finally {
  await rows.close()
}
```

Paged iterators and the three `stream*` methods share the same close behavior.
Breaking a `for await` loop calls `return()`. Both `close()` and `return()` are
idempotent, discard unread rows, finish a pending read as done and prevent
further requests. Aborting the signal rejects the pending or next read with
the caller's reason. The cache, session and other iterators remain usable.

Consume the iterator to completion to observe any terminal error after the
received rows. A failed page never advances to the next cookie. Paged values
retain duplicate and null rows. Passing a filter to `keys`, `entries` or
`values` still materializes a set. No iterator can recover rows or errors
omitted by an older proxy.

### Server offset pages

Use `entryPager`, `valuePager` or `keyPager` with a stateless filter and a positive page size.
Each navigation request uses a fresh Java LimitFilter. For gRPC, deploy the fixes for
[ordered queries](https://github.com/oracle/coherence/issues/228) and
[page boundaries](https://github.com/oracle/coherence/issues/248) first.
The client cannot infer these capabilities from a version string. Older proxies
can fail the request or return incorrect pages.

```ts
const pages = cache.entryPager(Filters.always(), 20, new SafeComparator())
const first = await pages.next()
const fourth = await pages.page(3)
const third = await pages.previous()
```

Key pages use server order. Entry and value pages accept a value comparator.
Writes, partition movement and ties can shift rows between requests. Use a single
stream when you need to consume every response from one query. Only a successful
page advances the cursor. After a short page, `next()` stays empty until you move
explicitly. Pass an AbortSignal as the last argument to cancel a request.

Native Extend supports these methods on pass-through POF proxies. Its LimitFilter
member/skip state belongs to one pager and cache binding, separately from ordinary
query transfer cookies. Key pages request keys only. The stateless predicate rules
are the same as the gRPC pager; key restrictions, associated-partition selectors and
nested LimitFilters are rejected. Associated application keys retain their complete
serialized identity. Ordinary restricted key queries retain their checked entry
transfer compatibility behavior.

Native entry/value ordering accepts only natural `new SafeComparator()` (ascending,
nulls first) or `new InverseComparator()` (descending, nulls last), with homogeneous
Java Short, Integer, Long, Boolean or String values plus null. The client validates
and stably sorts all returned candidates, then applies the requested offset once.
Duplicate values are retained; encounter order resolves ties within a reply only.
Ascending nulls-last and custom/property comparators are rejected because the server
may omit candidates that local sorting cannot recover. Each response, including the
ordered prefix, is bounded to 16 MiB and 1,048,576 rows. Ordering does not decode
application objects from discarded candidates.

Native pages require an unchanged channel and cache generation through final
validation and application decoding. After connection loss or observed truncate,
explicitly call `page(0)` to restart. After release or destroy, acquire a new handle
and pager. Cancellation does not advance state or replay the request. These are
weakly consistent offset pages, without snapshot or reconnect-resume guarantees.
Stock CE 14.1.1-0-29, 14.1.2-0-10, 15.1.1-0-6 and 26.10 are compared with Java remote
Extend in [the paging proof](test/extend/paging.cjs).

### Associated-key queries

Apply `associatedWith` last to search the partition that holds a key, even when
the key itself is absent. The server selects the partition. A matching row can
have any key in that partition.

```js
const selected = Filters.greater(Extractors.identity(), 10).associatedWith('anchor')
for await (const { key, value } of scores.streamEntries(selected)) {
  console.log(key, value)
}
```

`Filters.associatedWith(predicate, key)` is equivalent. Use a JSON scalar or a
[typed POF key](POF.md) with keys, entries or values queries. This restriction
cannot be nested or used in listeners, views, processors or aggregations.

A v0 proxy can deliver the same key repeatedly for these queries. The client
keeps one identity per distinct returned key for the duration of the query and
emits its first row. Associated value queries read entries so `streamValues`
can preserve equal values under different keys. `values()` keeps its set semantics.

### Additional POF controls

The [POF control list](test/pof/README.md#supported-controls) covers comparisons,
composite filters, property extraction, indexes, natural ordering and Count.
Use `bigint` operands for Long fields. Unsupported controls reject the request locally.
See [key and POF field extraction](POF.md#key-and-pof-field-extraction) for key queries,
binary field projections and indexed updates.
For vector-capable CE releases, see [native POF similarity search](POF.md#vector-search)
for typed vectors, document chunks, distance algorithms and binary quantization indexes.
POF supports key, all-entry and filtered map listeners. Use `Filters.event(predicate, mask)`
to specify transitions explicitly. For an ordinary predicate, the client requests all
matching event types. Lite subscriptions can share a full payload with other listeners.

Use stable, immutable keys. POF bulk results and listeners match the entire serialized key,
so independently constructed keys with identical bytes match. Numeric widths and property
indexes matter. Changing a key's schema or data version can change its bytes and partition.

A `Session` is constructed using an `Options` instance, or a generic object with the same keys and values.

The currently supported properties are:
* `format` - the session default, either `'json'` or `'pof'`.
* `pofTypes` - session-local portable type bindings. Each binding supplies a stable application
  `typeId` (1000 or above), `version`, `ctor` and indexed `properties` matching the Java schema.
  A property type is `'String'`, `'Integer'`, `'Long'`, `'Boolean'` or the numeric ID of another
  registered type. Cycles are unsupported. Use a no-argument constructor for writable fields or
  a `create(fields)` factory returning a fresh instance for an immutable class.
  See the [Account example](test/pof/account.js) and [immutable key and version bindings](test/pof/portable.js).
  The session freezes a copy of its bindings. By default unknown properties and version mismatches
  fail on read. For append-only value schemas, set `evolvable: true`. Missing numeric fields default
  to zero, booleans to false and strings and nested objects to null. To preserve newer fields and
  the incoming data version, edit and write back the **same decoded instance**. Copying its visible
  properties into a new object loses the private remainder. Unsupported wire types fail on read.
* `address` - the address of the Coherence gRPC proxy.  This defaults to `localhost:1408`.
* `cacheProtocol` - [cache and map transport](#choosing-the-cache-protocol), either `'v0'` (default) or `'v1'`.
* `requestTimeoutInMillis` - the gRPC request timeout in milliseconds.  This defaults to `60000`.
* `callOptions` - gRPC call options. On v1 each request uses its own deadline.
  Transport options apply when opening the shared stream.
* `tls` - options related to the configuration of TLS.
    - `enabled` - determines if TLS is enabled or not.  This defaults to `false` (NOTE: assumes `true` if all three `COHERENCE_TLS_*` (see subsequent bullets) environment variables are defined)
    - `caCertPath` - the path to the CA certificate.  This may be configured using the environment variable `COHERENCE_TLS_CERTS_PATH`
    - `clientCertPath` - the path to the client certificate. This may be configured with the environment variable `COHERENCE_TLS_CLIENT_CERT`
    - `clientKeyPath` - the path to the client certificate key. This may be configured with the environment variable `COHERENCE_TLS_CLIENT_KEY`

*NOTE*: If testing locally generated certificates, set `COHERENCE_IGNORE_INVALID_CERTS` to `true` to disable
TLS validation of the certificates.

```typescript
const { Session } = require('@oracle/coherence')

let session = new Session()
```

This is the simplest invocation which assumes the following defaults:
* `address` is `localhost:1408`
* `requestTimeoutInMillis` is `60000`
* `tls` is `disabled`

To use values other than the default, create a new `Options` instance, configure as desired,
and pass it to the constructor of the `Session`:

```javascript
const { Session, Options } = require('@oracle/coherence')

const opts = new Options()
opts.address = 'example.com:4444'

let session = new Session(opts)
```

or instead of an `Options` instance, using a generic JavaScript object:

```javascript
const { Session } = require('@oracle/coherence')

const opts = new Options({address: 'example.com:4444'})

let session = new Session(opts)
```

As of v1.2.3 of the JavaScript Client for Oracle Coherence, it's now possible to use the Coherence
NameService to lookup gRPC Proxy endpoints.  The format to enable this feature is
`coherence:///<host>([:port]|[/cluster-name]|[:port/cluster-name])`

For example:
 * `coherence:///localhost` will connect to the name service bound to a local coherence cluster on port `7574` (the default Coherence cluster port).
 * `coherence:///localhost:8000` will connect to the name service bound to a local coherence cluster on port `8000`.
 * `coherence:///localhost/remote-cluster` will connect to the name service bound to a local coherence cluster on port `7574` (the default Coherence cluster port) and look up the name service for the given cluster name.  Note: this typically means both clusters have a local member sharing a cluster port.
 * `coherence:///localhost:8000/remote-cluster` will connect to the name service bound to a local coherence cluster on port `8000` and look up the name service for the given cluster name.  Note: this typically means both clusters have a local member sharing a cluster port.

While this is useful for local development, this may have limited uses in a production environment.  For example,
Coherence running within a container with the cluster port (`7574`) exposed so external clients may connect.  The
lookup will fail to work for the client as the Coherence name service return a private network address which
won't resolve. Lastly, if connecting to a cluster that has multiple proxies bound to different ports, gRPC, by default,
will use the first address returned by the resolver.  It is possible to enable round-robin load balancing by including
a custom channel option when creating the session:

```typescript
const { Session } = require('@oracle/coherence')

const opts = new Options({address: 'coherence:///localhost',
  channelOptions: {'grpc.service_config': JSON.stringify({ loadBalancingConfig: [{ round_robin: {} }], })}})

let session = new Session(opts)
```

It's also possible to control the default address the session will bind to by providing
an address via the `COHERENCE_SERVER_ADDRESS` environment variable.  The format of the value would
be the same as if you configured it programmatically as the above example shows.

Once the session has been constructed, it will now be possible to create maps and caches.

#### Basic Map Operations

The map (`NamedMap`) and cache (`NamedCache`) implementations provide the same basic features as the Map provided
by JavaScript except for the following differences:

* key equality isn't restricted to reference equality
* insertion order is not maintained
* `set()` calls cannot be chained because of the asynchronous nature of the API

> NOTE: The only difference between `NamedCache` and `NamedMap` is that the 'NamedCache' allows associating a
> `time-to-live` on the cache entry, while `NamedMap` does not

For the following examples, let's assume that we have a Map defined in Coherence named `Test`.
To get access to the map from the client:

> NOTE: If using the Docker image previously mentioned for testing, you don't need to worry about the details of the map name.  Any name will work.

```javascript
let map = session.getMap('Test')
```

Once we have a handle to our map, we can invoke the same basic operations as a standard JavaScript Map:
```javascript
await map.size
// (zero)

await map.set('key1', 'value1')
await map.set('key2', 'value2')
// returns a Promise vs the map itself, so these can't be chained

await map.size
// (two)

await map.get('key1')
// value1

await map.has('key2')
// true

await map.has('key3')
// false

await map.keys()
// ['key1', 'key2']

await map.values()
// ['value1', 'value2']

await map.entries()
// [{key: 'key1', value: 'value1'}, {key: 'key2', value: 'value2'}]

await map.forEach((value, key) => console.log(key + ': ' + value))
// prints all of the entries
```

#### Near Caches

Use `await cache.near()` to keep frequently read entries in memory. It opens
an independent read handle on a `NamedCache` or `NamedMap`. The ordinary handle
continues to send reads, writes and queries to the server. JSON and POF are
supported. The default mode is `invalidate`. See [Local readers and views](VIEWS.md)
for how the two APIs differ and which Extend options are still under consideration.

```js
const scores = session.getCache('scores')
const near = await scores.near({
  mode: 'invalidate', maxEntries: 1000, maxBytes: 16 * 1024 * 1024,
  ttlMillis: 60000, maxInFlight: 256
})
try {
  const score = await near.get('Ada')
  const team = await near.getAll(['Ada', 'Lin'])
  const guest = await near.getOrDefault('Grace', 0)
  console.log(score, team.size, guest, near.stats)
} finally {
  await near.close()
}
```

The example shows the defaults. Limits are positive integers.

- With the default mode, creation waits for an all-entry lite listener ACK.
  For sparse access use `await cache.near({ mode: 'present' })`. This waits
  for each key's subscription before its first fill. Concurrent readers
  share the wire registration. A cold bulk read can require many ACKs.
  `auto` currently selects `present`. Both also work on encoded POF readers.
  Insert, update, delete and expiry events invalidate affected keys. A shared
  listener can request full values. The near cache ignores event values.
  Changing between lite and full delivery clears the affected readers before
  unsubscribe. Reads bypass them until the replacement or rollback is acknowledged.
- `get` returns `null` on a miss. `getOrDefault` uses the default only on
  absence. `getAll` returns only present keys, including stored nulls.
  The cache retains neither misses, caller defaults nor failed responses.
  Concurrent reads share pending requests and bulk reads fetch only missing keys.
- The least recently used entries leave when either resident limit is reached.
  For typed reads, `maxBytes` counts the ASCII key identity (cache prefix plus base64) and
  encoded value bytes. Encoded POF handles count the two wire frames instead. Oversized rows are served without retention. Returned
  values are decoded separately for each caller. See [JSON key identity](#json-key-identity)
  for key validation rules.
- `maxInFlight` limits the number of keys in active fills per handle. Larger
  bulk reads run in batches. The resident budget excludes outstanding requests,
  caller results and JavaScript object overhead.
- `ttlMillis` bounds the local lifetime from insertion. Hits do not extend it.
  Expiration is checked on access and is independent of the server TTL.
  A detected listener gap clears the front and reads bypass it until the
  subscription is acknowledged again. Truncation also clears all entries.
- Writes through the same session invalidate affected keys before dispatch
  and again on completion, including conditional failures and timeouts.
  This covers bulk operations, entry processors and encoded POF writes.
  Each reader bypasses affected keys until the last overlapping write settles.
  That includes readers opened while a write is in progress. Clear, truncate,
  unknown processor targets and writes through another format flush the whole
  front. The client also uses whole-front bypass when the first reader joins
  mid-write or tracking another batch could exceed 256 pending write keys.
  A delayed write acknowledgement never populates the reader with the submitted
  value. The next read fetches the current mapping, including a newer update
  or deletion by another session.
- **Visibility is eventual.** Remote writes become visible as events arrive.
  An overlapping read can still return an earlier value. Invalidation prevents
  a delayed reply from warming the cache. A timed-out write may commit later,
  and silent event loss can leave stale data until local expiration.
  Use `scores.get(key)` for an authoritative read.
- `close()` releases just this reader and is safe to repeat. Pass an
  `AbortSignal` as `signal` to cancel opening or close the reader. Once
  `near.closed` is true, pending loads and further reads reject. Sibling
  readers keep their own limits, statistics and subscriptions. Release of
  the backing handle, cache destruction and session close retire its readers.
  Reopening a cache with the same name starts with a fresh front.

Each read of `near.stats` returns an immutable snapshot for this handle.
`hits` and `misses` count eligible lookups per key, deduplicating stable
keys within a bulk request. Joining an outstanding load counts as a miss.
`bypasses` counts reads during gaps and overlapping writes.
These reads do not count as misses.
`evictions`, `expirations` and `invalidations` count resident entries
removed by capacity, local TTL and invalidation respectively. Discarding
a pending fill does not count as a removal. `residentEntries` and
`residentBytes` use the same accounting as the limits above and drop to
zero on close.

#### Bundling concurrent reads

Share one reader when many callers need distinct keys at about the same
time. It collects up to `maxSize` callers for at most `delayMillis` before
sending GetAll. No values are retained after delivery. Duplicate callers
receive independent copies. A missing key returns `undefined`, and a stored
null returns `null`.

```js
const reads = cache.readBundler({ maxSize: 32, delayMillis: 5 })
try {
  const [a, b] = await Promise.all([reads.get('a'), reads.get('b')])
} finally {
  reads.close()
}
```

Pass `{ signal, deadline, metadata }` as optional arguments to `get`.
An absolute deadline includes collection time. Custom metadata always uses
a separate request. Cancellation removes one caller and the final departure
cancels the RPC. A failed stream discards the whole batch. A decoding error
affects only the corresponding value. Closing the reader cancels outstanding
calls and leaves the source open.

#### Querying the Map

Coherence provides a rich set of primitives that allow developers to create advanced queries against
a set of entries returning only those keys and/or values matching the specified criteria.
See the [documentation](https://oracle.github.io/coherence/23.09/api/java/index.html) for details
on the Filters provided by this client.

Let's assume we have a `NamedMap` in which we're storing `string` keys and some objects with the structure of:

```
{
  name: <string>
  age:  <number>
  hobbies: [] // of string
}
```

First, let's insert a few objects:

```javascript
await map.set('0001', {name: "Bill Smith", age: 38, hobbies: ["gardening", "painting"]})
await map.set('0002', {name: "Fred Jones", age: 56, hobbies: ["racing", "golf"]})
await map.set('0003', {name: "Jane Doe", age: 48, hobbies: ["gardening", "photography"]})
```

Using a filter, we can limit the result set returned by the map:

```javascript
const { Filters } = require('@oracle/coherence')

// ...

await map.entries(Filters.greater('age', 40))
// [{key: '0002', value: {name: "Fred Jones"...}}, {key: '0002', value: {name: "Jane Doe"...}}]

await map.keys(Filters.arrayContains('hobbies', 'gardening'))  
// ['0001', '0003']

await map.values(Filters.not(Filters.arrayContains('hobbies', 'gardening')))
// [{name: "Fred Jones", age: 56, hobbies: ["racing", "golf"]}]
```

#### Continuous Query Caches

Use `await cache.view(predicate, options)` on a `NamedCache` or `NamedMap` to keep a
filtered set of entries in memory. Creation waits for the server to acknowledge
both subscriptions, return the initial query and reconcile changes observed
during loading. The view captures the predicate once. The initial query, both
subscriptions, repairs and replacement snapshots all use that same predicate.

You can combine comparisons with `Filters.like`, `regex`, `present`, `contains`,
`containsAny` and `containsAll`. For example,
`Filters.like(Extractors.key(), 'order!_%', '!')` selects string keys starting
with the literal prefix `order_`. Use identity, property or chained property
extractors on values or keys. Direct [POF paths](POF.md#key-and-pof-field-extraction)
such as `Extractors.pof(1, 'Long').fromKey()` require a POF session and POF storage.

The view rejects method calls, multi-extractors, custom subclasses, event filters,
paging and query-only key restrictions before subscribing. Ordinary backing
queries retain their existing extractor support.

```js
const { Filters, Extractors } = require('@oracle/coherence')
const scores = session.getCache('scores')
const view = await scores.view(Filters.greater(Extractors.identity(), 10), {
  maxEntries: 10000, maxBytes: 8 * 1024 * 1024, maxDirtyKeys: 1000
})
try {
  view.on('reset', metrics => console.log('Reloading', metrics.lastCause))
  view.on('state', metrics => console.log(metrics.state))
  console.log(view.size, view.has('Ada'), view.get('Ada'))
  for await (const [name, score] of view) console.log(name, score)
} finally {
  await view.close()
}
```

If you need membership only, use `await cache.keyView(predicate, options)`.
The returned `ContinuousKeySet<K>` supports `size`, `has(key)`, `keys()` and
`for await (const key of view)`. It requests lite membership events and runs
filtered key queries for both loading and repair. It stores only key identities,
so you can track a matching key even without a local binding for its POF value.
A change that stays inside the predicate needs no repair. There is no value
lookup on this view. A later backing cache read can observe a different state.

Use `cache.projectedView(predicate, project, options)` to retain a smaller
value for each matching key. For example, keep balances for EUR accounts.

```js
const balances = await accounts.projectedView(
  Filters.equal('currency', 'EUR'),
  account => account === null ? null : account.balance
)
try {
  for await (const [id, balance] of balances) console.log(id, balance)
} finally {
  await balances.close()
}
```

The server evaluates the predicate on original entries. The client receives
full source values and runs the same local function on matching rows during
loading, repair and recovery. Only encoded results and key identities count
toward resident bytes. A null result retains the key with zero value bytes.
Use a fast, deterministic synchronous function. It can receive a stored null
and must return null or a value that round-trips through the session serializer.
A thrown error, promise, `undefined` or lossy conversion rejects the initial
load. On an open view this discards the batch, withdraws reads and starts
bounded recovery from a fresh query. The client never publishes partial
results. Check the projection error's `cause` for details.

For server extraction, use `await cache.extractedView<string>(predicate, Extractors.extract('owner'))`.
The source predicate selects entries before extraction. The server sends the property
for both the initial query and repairs. Use identity, a property or a property chain.
A null result retains membership. The v0 client verifies the matching keys with a
separate query because a failed invoke-all stream can omit rows without a final
error. A mismatch discards the generation. This also applies to concurrent changes
in membership between the two calls.

For atomic, single-entry writes through a view, use a predicate on the key alone.

```ts
const orders = await cache.writableView(Filters.like(Extractors.key(), 'order-%'))
try {
  const accepted = await orders.set('order-1', 0)
  if (accepted) await orders.delete('order-1')
} finally {
  await orders.close()
}
```

The owner evaluates the frozen predicate and mutates the entry in one invocation.
A rejected key returns false, as does deleting an absent entry. An uncertain
reply withdraws that generation without replaying the write. Closing prevents
new writes and leaves an already submitted request to finish.

All views share the lifecycle, limits and iteration rules below.

- Reads are synchronous and local. On a value view, `get` returns `undefined` for absence and
  `null` for a present null. `has` distinguishes those cases. Changing a returned
  key or value leaves the view unchanged. Only a writable view accepts mutations.
- `view.select((key, value) => value !== null)` returns detached pairs from one
  committed local image. A key view takes a predicate on the key alone and
  returns keys. Omit the predicate to select every row. Use synchronous callbacks.
- `view.entries()`, `keyView.keys()` and async iteration capture the current generation.
  The first advance snapshots its row references. Ordinary updates leave this
  iteration stable. A reset or close invalidates the iterator, so discard any
  partial result and start a new iteration after `await view.whenReady()` succeeds.
- **Consistency is eventual.** While `ready`, the view serves the last committed
  data during ordinary repairs. An acknowledged write can precede its event.
  `whenReady()` waits for a usable view and cannot guarantee read-your-writes.
  Use a fresh server query when the result must reflect a completed write.
- To repair the view, the client queries the server for up to 256 changed keys
  at a time under one deadline. It stages all chunks before updating the view.
  POF restrictions retain the type of each validated key, including numeric
  width, signed zero, Binary and registered records. JSON restrictions use
  strings, booleans and 32-bit integers. A batch containing another supported
  JSON key uses one full filtered query and applies only the requested rows.
- A detected event gap, truncate or repair failure withdraws the image. Reads
  throw while `recovering`. The client rebuilds from the server and signals
  `ready` after reconciliation. Events have no replay guarantee. Silent losses
  can leave stale data until a reload. Set `verifyIntervalMillis` to opt into
  periodic full reloads, which also interrupt reads.
- Pass an `AbortSignal` as `signal` to cancel creation or close the view.
  `close()` is idempotent and waits for cleanup. Other views and cache listeners
  retain their subscriptions. Release, destruction and session close also end
  the view. Reads throw and `whenReady()` rejects in `closed` and `failed`.

By default a view allows 100,000 entries, 64 MiB of encoded working data and
4,096 pending keys. `timeoutMillis` defaults to 30,000 for a synchronization
or repair. Pending work exceeding its budget triggers recovery. Oversized
resident results, exhausted retries or a synchronization timeout fail the
view. Creation rejects if the initial load fails.

`view.metrics` is a frozen snapshot. A `state` event carries a snapshot on
each transition. A `reset` event carries the snapshot at the start of recovery.
`view.ready` is shorthand for `view.state === 'ready'`.

| Metric | Meaning |
| --- | --- |
| `state` | `ready`, `recovering`, `closed` or `failed` |
| `residentEntries` | Published rows, zero while unavailable |
| `residentBytes` | ASCII key identities including cache prefix and base64, plus any retained value bytes |
| `pendingKeys` | Distinct keys queued or in flight, counting a repeated key once |
| `resyncCount` | Successful full reloads after the initial load |
| `lastCause` | Most recent recovery trigger or capacity failure, initially `undefined` |

The working byte budget also covers queued keys and staged rows. It excludes
JavaScript object overhead, caller-owned copies and references retained by open
iterators. Finish or break out of iterations promptly.

See the runnable [JavaScript](test/view/example.js) and [TypeScript](test/view/example.mts)
examples and [write churn comparison](test/view/README.md). The
[view design notes](VIEWS.md) compare the current API with Java and Extend.

##### Local change subscriptions

Use `view.changes()` on an entry, key or projected view to follow its committed
results. Each iterator starts on its first read. It replays the current rows
as inserts, then emits `synchronized` even for an empty view. Later repairs
can combine several writes. Equal encoded results produce no update.

```js
// Track a view of string keys. Discard the old image on a gap.
const members = new Set()
const changes = view.changes({ maxPending: 10002, maxBytes: 8 * 1024 * 1024 })
for await (const change of changes) {
  switch (change.kind) {
    case 'reset': members.clear(); break
    case 'insert': members.add(change.key); break
    case 'delete': members.delete(change.key); break
    case 'synchronized': console.log(change.generation, members.size); break
  }
}
```

Each change has a `generation`. A reset discards queued work for the retired
generation. Wait for the replacement inserts and `synchronized` before using
the rebuilt result. Keys-only changes carry no values. Other inserts include
`newValue`, deletes include `oldValue` and updates include both. A present
side can be null. Keys and values are detached copies.

Allow room for the full replay. The default `maxPending` is the view's entry
limit plus two markers. The default `maxBytes` is the view's byte limit.
Overflow throws `ViewCapacityError` on that iterator only. Use one pending
read per iterator. A loop break or `await changes.close()` detaches it.
Pass `signal` to cancel a subscription, including a pending read. Closing the
view ends its streams. A terminal failure rejects the next read once.

##### Local projection indexes

Use `index()` on a ready projected or extracted view for repeated lookups.
`index.rangeKeys(lower, upper, includeLower, includeUpper)` returns keys in ascending
order for homogeneous string, number or bigint results. Bounds are inclusive by
default. Pass null or omit a bound for an open end. Equal ranks retain every key.
Look up null results separately with `index.keys(null)`.
Building it scans the committed rows once. Repairs update the buckets as
the rows change. Both creation and lookup are synchronous and local.

```js
const lengths = await cache.projectedView(Filters.present(), text => text?.length ?? null)
try {
  const index = lengths.index({ maxBytes: 4 * 1024 * 1024 })
  try {
    console.log(index.keys(5))     // keys whose strings have length five
    console.log(index.keys(null))  // keys with a present null projection
  } finally {
    index.close()
  }
} finally {
  await lengths.close()
}
```

`keys(result)` returns a frozen array of detached keys in unspecified
order. Lookups compare the exact encoded projection, so POF Integer `1`
and Long `1n` select distinct buckets. Use a probe that round-trips
through the session serializer. An absent result returns an empty array.

Each index covers one `generation`. A reset invalidates it immediately.
After `await lengths.whenReady()`, call `lengths.index()` again to rebuild.
The independent `maxBytes` defaults to the view's byte limit. An oversized
build throws `ViewCapacityError`. Later overflow closes only that index
and subsequent lookups throw the same error. Check `closed` and
`residentBytes` on the handle. Closing the view ends all its indexes.

#### Aggregation

Coherence provides developers with the ability to process some subset of the entries in a map,
resulting in an aggregated result. See the [documentation](https://oracle.github.io/coherence/23.09/api/java/index.html) for aggregators provided by this client.

Assume the same set of keys and values are present from the filtering example above:

```javascript
const { Aggregators, Filters } = require('@oracle/coherence')

// ...

await map.aggregate(Aggregators.average('age'))
// 47.3

await map.aggregate(Aggregators.sum('age'))
// 142

await map.aggregate(Filters.greater('age', 40), Aggregators.count())
// 2
```

An explicitly empty key iterable selects no entries: `map.aggregate([], Aggregators.count())`
returns zero, while other aggregators retain their server-defined empty result. To aggregate
the whole cache, omit the key selector or use `Filters.always()`.

Use the explicit numeric aggregators for one-shot Java Long or Double arithmetic.
On JSON, the deployed server needs the aliases from
[Coherence #264](https://github.com/oracle/coherence/issues/264#issuecomment-8262834402).
The same factories also work with POF.

```javascript
const total = await map.aggregate(Aggregators.longSum('age'))           // bigint | null
const mean = await map.aggregate(Aggregators.doubleAverage('age'))     // number | null
```

* `longMin`, `longMax` and `longSum` return `bigint` even for small results.
  Java converts inputs with `longValue()` and sums wrap at 64 bits.
* `doubleMin`, `doubleMax`, `doubleSum` and `doubleAverage` return `number`.
  Signed zero, NaN and infinities follow the server result. The client
  interprets quoted nonfinite values only in Double result positions.

All seven ignore nulls and return `null` for empty or all-null selections.
The same result types apply in priority, composite and grouped results.
A missing alias surfaces as a server error. The client does not probe the
deployment or retry with different arithmetic. The default `sum` and
`average` and the set of continuous aggregators are unchanged.
See [numeric examples and server differences](POF.md#aggregation-results).

For other aggregates, the built-in JSON serializer preserves bare integer
tokens outside JavaScript's safe integer range as `bigint`. For example, a
distinct result containing Java Long values `9007199254740992` and
`9007199254740993` returns two distinct bigint values. Safe integer tokens and
floating-point tokens remain numbers. Tagged Java BigInteger and BigDecimal
results retain the existing `bigint` and `Decimal` mappings, including inside
priority, composite, grouped and reducer results. Ordinary cache value reads
keep their existing JSON decoding. This preserves numeric magnitude; use POF
when the Java numeric width must also remain distinct.

JSON group and reducer results keep their entry-array shape. An omitted nullable
group label or projected value is returned as an explicit `null`; reducer keys
must still be present and pass the [key identity checks](#json-key-identity).
Composite results retain one position per child, including null results.
Nested map wrappers keep their existing `entries` representation. Application
objects returned as values keep their own fields.

The client checks JSON and POF replies against the aggregator it sent. This
includes known JSON aliases emitted by a custom encoder. Each reducer can
report a key only once across all its groups. Two separate reducers in a
composite can each report that key. A malformed container, a duplicate key
or a key outside an explicit selection rejects the whole result before the
client decodes projected values. A JSON map wrapper must include `entries`,
even when the list is empty. Custom aggregators with unknown aliases retain
their own result shapes.

Maintained aggregates use the same JSON result decoder.
JSON aggregate frames are limited to 16 MiB, 65,536 nodes and 64 nested levels.

Empty JSON reducers still require a server that can serialize their empty map
result ([Java #259](https://github.com/oracle/coherence/issues/259)). A server
serialization error is propagated without replacing it with an empty result.

##### Continuous aggregation

When you read the same aggregate repeatedly, you can ask Coherence to
maintain it on the storage members. Define a Count, Min, Max, Sum, Average
or Distinct operation with a [view predicate](#continuous-query-caches).
Use `Filters.always()` for all entries. Creating the definition freezes the
filter and aggregator locally. Each `query()` reads the current result.

```js
// This application owns the registration on the scores cache.
const scores = session.getCache('scores')
const aboveTen = Filters.greater(Extractors.identity(), 10)
const count = scores.continuousAggregation(aboveTen, Aggregators.count())
await count.register()
try {
  await scores.set('a', 12)
  console.log(await count.query({ signal: AbortSignal.timeout(5000) }))
} finally {
  await count.remove()
}
```

**Equivalent definitions share one registration.** Removing it affects
every client using the same cache, filter and aggregator. If another
application manages the definition, call only `query()`. Releasing a handle
or closing a session ends its pending calls and leaves the registration
in place. A lost reply can leave the outcome of a registration or removal
unknown. The client never replays either operation.

Each call opens a private gRPC v1 stream on the session channel with the
cache's scope and serializer. It requires CacheService protocol 2. A proxy
selecting version 1 causes `ContinuousAggregationUnsupportedError`. All
storage owners must also support continuous aggregation. Backing service
errors reach the caller without a fallback scan. Ordinary cache operations
and listeners keep using the selected cache protocol.

Pass an optional `signal` or absolute `deadline` (Date or Unix milliseconds)
to any operation. One deadline covers negotiation, cache acquisition and
the operation. Results use the same conversions as `aggregate()`. In
TypeScript specify the decoded shape, for example
`scores.continuousAggregation<number>(aboveTen, Aggregators.count())`.
The query type also allows null for empty aggregates.

#### Entry Processing

An entry processor allows mutation of map entries in-place within the cluster instead of bringing the entire object
to the client, updating, and pushing the value back.  See the [documentation](https://oracle.github.io/coherence/23.09/api/java/index.html) for the processors provided by this client.

Assume the same set of keys and values are present from the filtering and aggregation examples:

```javascript
const { Filters, Processors } = require('@oracle/coherence')

// ...

// targeting a specific entry
await map.invoke('0001', Processors.extract('age'))
// returns: 38

// target all entries across the cluster
await map.invokeAll(Processors.extract('age'))
// returns: [['0001', 38], ['0002', 56], ['0003', 48]]

// target all entries matching filtered critera
await map.invokeAll(Filters.greater('age', 40), Processors.extract('age'))
// returns: [['0002', 56], ['0003', 48]]

// incrementing a number 'in-place'
await map.invokeAll(Filters.greater('age', 40), Processors.increment('age', 1))
// returns [['0002', 57], ['0003', 49]]

// dotted numeric paths read and update the same nested property
await map.invoke('0001', Processors.increment('child.n', 1))
await map.invoke('0001', Processors.multiply('child.n', 2, true)) // returns the previous value

// update a value 'in-place'
await map.invoke('0001', Processors.update('age', 100))
// returns true meaning the value was updated
await map.get('0001')
// the value will reflect the new age value
```

Numeric processor string arguments are dot-delimited property paths; empty path
components are rejected. Pass `null` for whole-value arithmetic. If a map key
literally contains a dot, supply an explicit `extractor.CompositeUpdater` pairing
`new extractor.UniversalExtractor('child.n')` with
`new extractor.UniversalUpdater('child.n')`. This targets the literal key.
The default numeric result is the updated value; `true` or `returnOldValue()`
requests the previous value on both JSON and POF.

Before dispatch, JS checks encoded JSON increments and multipliers for a
numeric operand. It checks updater and manipulator types, follows both sides
of a composite updater, and rejects blank invocation method names. These
checks apply throughout a processor chain. A null or omitted updater selects
whole-value replacement. A composite updater requires both children.
Registered application numbers retain their own encoding.

`map.invokeAll([], processor)` returns an empty map locally after validating the request.
It does not invoke the processor or invalidate near readers. Use `map.invokeAll(processor)`
or `Filters.always()` to process all entries; an empty key iterable is not an all-entry selector.

An empty map passed to `Processors.conditionalPutAll` or `Processors.versionedPutAll`
is the processor's update operand. It leaves selected entries unchanged, while other
steps in a composite processor still execute. It does not replace the invocation's
key or filter selector.

For JSON, the client checks each embedded map against its original ordered keys
when encoding the request. A value encoder or `toJSON` method that changes,
drops or duplicates a target causes the invocation to fail before dispatch or
near-cache invalidation. Separate processors can update the same key.

JSON versioned writes reject missing or null proposals before dispatch, including
values omitted or replaced with null by a getter, type handler or `toJSON`.
Every proposal in `versionedPutAll` is checked, including nested processors.
Non-null proposals must still represent a Java `Versionable` value; this check
does not establish that an arbitrary application type implements that interface.
Ordinary conditional writes continue to support null values.

JSON extraction processors and index definitions validate required extractor
children after serialization, before dispatch. Missing children, empty extractor
chains, and updaters used as extractors are rejected, including in nested processor
and comparator definitions. `Processors.extract()` still selects the identity
extractor, and an index comparator remains optional. Custom controls and ordinary
application operands retain their existing encoding.

Composite processor replies must contain one result per submitted child, including
nested composites. JS captures this shape from the encoded request and checks the
reply before application decoding. Conditional subtrees may return null and bulk
invocations may omit rows; ordinary leaf results remain nullable. A malformed bulk
reply rejects the entire result after the request terminates, retaining near-reader
write fences until then. Errors do not imply rollback, and mutations are never replayed.

`processor.andThen(next)` returns a new chain and leaves the original chain and any
older wrappers unchanged. Keep the returned value when extending a chain. Earlier
versions modified an existing composite in place. Each chain owns its step array;
the individual processors remain shared, so configure their options before composing.
Appending another composite preserves its nested result array.

Required conditional guards and nested built-in controls are validated before an
RPC or near-cache invalidation. JSON validation checks the final serialized shape,
including changes made by `toJSON` or registered handlers. Missing guards are errors;
nullable values and optional index comparators remain supported. Empty `Filters.all()`
matches every entry and empty `Filters.any()` matches none. Custom controls remain
supported, with their own contracts. Built-in control traversal is limited to 64
levels and 100,000 nodes; application operand values are not treated as controls.

Use event filters such as `Filters.event(...)` only for listeners. For queries,
conditional processors, conditional indexes and group `HAVING` clauses, pass
the underlying predicate. JSON requests reject event filters in these positions
even inside logical expressions or after custom serialization.

### Events

Coherence provides the ability to subscribe to notifications pertaining to a particular map/cache.
Registration works similarly to event registration with Node, with some key differences.  In addition
to listening for specific events, it is possible to listen to events for changes made to a specific key, or using
a Filter, it's possible to limit the events raised to be for a subset of the map entries.

Now, let's register a listener:

```javascript
import { event } from '@oracle/coherence'

const MapEventType = event.MapEventType
const MapListener = event.MapListener

const handler = (event: MapEvent) => { 
  console.log('Event: ' + event.description 
    + ', Key: ' + JSON.stringify(event.key) 
    + ', New Value: ' + JSON.stringify(event.newValue)
    + ', Old Value: ' + JSON.stringify(event.oldValue))
}

const listener = new MapListener()
  .on(MapEventType.INSERT, handler)
  .on(MapEventType.UPDATE, handler)
  .on(MapEventType.DELETE, handler)

// register to receive all event types for all entries within the map
await map.addMapListener(listener)

await map.set('a', 'b')
// Event: insert, Key: a, New Value: b, Old Value: null

await map.set('a', 'c')
// Event: update, Key: a, New Value: c, Old Value: b

await map.delete('a')
// Event: delete, Key: a, New Value: null, Old Value: c

// remove the listeners
await map.removeMapListener(listener)

// =======================================

// Assume the previous listener as well as the following key and values
//   ['0001', {name: "Bill Smith", age: 38, hobbies: ["gardening", "painting"]}]
//   ['0002', {name: "Fred Jones", age: 56, hobbies: ["racing", "golf"]}]
//   ['0003', {name: "Jane Doe", age: 48, hobbies: ["gardening", "photography"]}]

// Add handlers for updates to '0001'
await map.addMapListener(listener, '0001')

await map.update('0002', '0002')
// does not generate any events

await map.invoke('0001', Processors.increment('age', 1))
// Event: update, Key: 0001, New Value: {name: "Bill Smith", age: 39, hobbies: ["gardening", "painting"]}, Old Value: {name: "Bill Smith", age: 38, hobbies: ["gardening", "painting"]}

await map.delete('0001') 
// does not generate any events

// remove the key listener
await map.removeMapListener(listener, '0001')

// =======================================

// Assume the same setup as the previous example, except instead of listening to events for a single key,
// we'll instead listen for events raised for entries that match the filtered criteria.
const filter = Filters.event(Filters.greater('age', 40), filter.MapEventFilter.UPDATED)

// Listen to all updates to entries where the age property of the entry value is greater than 40
await map.addMapListener(listener, filter) 

await map.invokeAll(Processors.increment('age', 1));
// Event: update, Key: 0002, New Value: {name: "Fred Jones", age: 57, hobbies: ["racing", "golf"]}, Old Value: {name: "Fred Jones", age: 56, hobbies: ["racing", "golf"]}
// Event: update, Key: 0003, New Value: "Jane Doe", age: 49, hobbies: ["gardening", "photography"]}, Old Value: "Jane Doe", age: 48, hobbies: ["gardening", "photography"]}

// remove the filter listener
await map.removeMapListener(listener, filter)
```

With two arguments, `map.addMapListener(listener, true)` requests lite events for all entries.
For a boolean key, pass the lite flag as a third argument. For example,
`map.addMapListener(listener, false, false)` requests full events for the key `false`.
Remove that key listener with `map.removeMapListener(listener, false)`.

Await `addMapListener` before relying on a subscription. The promise resolves once
the proxy acknowledges registration, or immediately if an existing registration
already supplies the requested payload. A listener can receive events while the
acknowledgement is still in flight. Keep keys and filters stable until removal.
Subscriptions with identical serialized selectors share one server registration.
Lite listeners can receive values while a full listener is present.

When a single notification matches multiple subscriptions on the same
`MapListener`, its handlers run once for that notification. You can remove each
subscription independently. Separate notifications still reach the listener,
even when they have identical keys and values. Distinct listeners that share a
callback each invoke it.

Each `MapEvent` exposes the server's `synthetic` and `priming` flags even when
a lite listener receives no values. On v1, `change.expired` is the server's
boolean expiry flag. On v0 it is `undefined`. A synthetic deletion alone
doesn't identify its cause.

To request the current value when the server registers a single key, attach the
callback before subscribing.

```javascript
const prices = new event.MapListener({ priming: true })
prices.on(event.MapEventType.UPDATE, change => {
  console.log(change.priming ? 'Initial price' : 'Updated price', change.newValue)
})
await map.addMapListener(prices, '0001')
```

By default, gRPC priming applies to the shared key subscription. Adding the first priming listener
or removing the last one changes the server registration. All listeners on that
key can receive a priming event at registration and after reconnect. Joining an
already primed subscription doesn't request another initial value. While priming
is enabled for a key, the v0 proxy can omit `oldValue` even on ordinary updates
to full listeners sharing that key. Use a separate session if a listener needs
the old value. All-entry and filter listeners reject the priming option.

For an initial value targeted to each new gRPC listener, opt in with
`new event.MapListener({ priming: true, primingMode: 'listener' })`. The client
acknowledges the ordinary key subscription, then uses a temporary full-value
subscription to refresh just that new owner, including a lite owner. It waits for
both the matching acknowledgment and one validated priming event before delivery.
Re-adding the same owner does not refresh it. A failed addition discards its
initial event and leaves previously acknowledged owners registered.

This mode keeps the ordinary subscription free of the server's priming flag, so
full listeners retain ordinary old and new values. A legacy shared priming owner
on the same key still has the shared behavior described above; its initial events
do not refresh targeted owners. After a gap, ordinary registrations are
acknowledged before active targeted owners are refreshed. Removed owners stay
removed. Refreshes are weak observations, not an atomic snapshot or replay of
missed events. Native Extend already refreshes each new priming owner privately;
`primingMode` changes only the gRPC behavior.

Listener changes use the session's readiness and request timeouts. To cancel
a pending change, pass an `AbortSignal` as the fourth argument to `addMapListener`
or the third argument to `removeMapListener`. A failed change preserves previously
acknowledged listeners. A thrown or rejected event callback produces a Node warning
and other callbacks can still run.

After a stream gap or a change to the shared subscription options, discard stale local data on
`event.ListenerLifecycleEvent.RESET` and refresh it from the server on
`event.ListenerLifecycleEvent.READY`. Both events are emitted on the affected
`MapListener` with the stream generation. Recovery waits for acknowledgements.
It cannot replay missed events.

### Additional listener and task controls

Pass `new ValueChangeEventFilter(Extractors.extract('length()'))` to
`addMapListener` to receive updates that change the extracted length.
`new CacheEventFilter(4, null, EventOrigin.Natural)` selects explicit deletes.
Synthetic events can have several causes, including expiry. For POF full
listeners, `new SemiLiteEventFilter(2)` selects updates with the old value
omitted. Remove each listener with the same selector.

Event masks must be integers from 1 through 63. Cache-event origin masks must
be 1 (synthetic), 2 (natural), or 3 (both). Invalid masks reject locally before
a listener registration or removal enters the queue. JSON validates known
aliases after custom handlers and `toJSON`, including transformed selectors.
Unknown controls and application values retain their own serialization rules.
Recovery uses the validated selector bytes captured at registration.

Use `new ConditionalExtractor(predicate, extractor, forwardIndex)` as the
extractor for **both** addIndex and removeIndex. An ordered partial index can
still require a residual scan. To request scheduling from the server, wrap a
filter or processor in `PriorityFilter` or `PriorityProcessor`, for example
`new PriorityFilter(predicate, { schedulingPriority: 1, requestTimeout: 5000 })`.
Execution and request timeouts are milliseconds. Zero selects the server default
and -1 requests unlimited time. The client RPC deadline still applies.

### Projecting event values

Use `listenProjected` to select events with a filter and have Coherence extract
just the part of each old and new value you need. For example, on a string map
you can listen for lengths while an ordinary key listener receives the strings.

```typescript
const lengths = await map.listenProjected<number>(
  null, Extractors.extract('length()'),
  change => console.log(change.type, change.key, change.oldValue, change.newValue)
)
// Later, stop only this callback.
await lengths.close()
```

The first argument accepts a continuous view predicate or `null` for all entries.
The server evaluates the predicate on the original entries. The extractor works
on the values and can be identity, a property, a no-argument method such as
`length()`, or a chain of these. Key, binary-path and multi-extractors are
unsupported for the projection. Missing values are `null`. The key, cache name
and event flags describe the original change.

JSON and POF subscriptions follow the same listener lifecycle on v0 and v1. Only the
filter IDs selected by the server receive a transformed event. Equal projections
share a server registration and close independently. The optional fourth
`AbortSignal` cancels a pending registration. Use `close(signal)` to remove an
acknowledged subscription. Reconnection restores subscriptions without replay.

### Cut/Paste Example
Here's an example that can be pasted into a new node project that is using this library:

```javascript
const { Session } = require('@oracle/coherence')

let session = new Session()
let map = session.getMap('Test')

setImmediate(async () => {
  console.log("Map size is " + (await map.size))

  console.log("Inserting entry (key=1, value=One)")
  await map.set(1, "One")

  console.log("Inserting entry (key=2, value=Two)")
  await map.set(2, "Two")

  let entries = await map.entries();

  console.log("All entries")
  for await (const entry of entries) {
    console.log(entry.key + '=' + entry.value)
  }

  console.log("Key 1 is " + (await map.get(1)))
  console.log("Key 2 is " + (await map.get(2)))

  console.log("Deleting entry (key=1)")
  await map.delete(1)

  console.log("Map size is " + (await map.size))
  await session.close()
})
```

When run, it produces:

```bash
Map size is 0
Inserting entry (key=1, value=One)
Map entry is One
Deleting entry (key=1)
Map size is 0
```

### References
* Oracle Coherence JavaScript Client - https://oracle.github.io/coherence-js-client/
* Oracle Coherence CE Documentation - https://coherence.community/23.09/docs/#/docs/about/01_overview

## Contributing

This project welcomes contributions from the community. Before submitting a pull request, please [review our contribution guide](./CONTRIBUTING.md)

## Security

Please consult the [security guide](./SECURITY.md) for our responsible security vulnerability disclosure process

## License

Copyright (c) 2020, 2023 Oracle and/or its affiliates.

Released under the Universal Permissive License v1.0 as shown at
<https://oss.oracle.com/licenses/upl/>.
