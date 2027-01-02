# Native Extend POF session tests

[JS #340](https://github.com/oracle/coherence-js-client/issues/340) exercises
the [public session factory](../../README.md#choosing-a-session-transport) on
a stock Java proxy. The scripted tests also serve gRPC and Extend calls in
the same Node process. The Java fixtures stay outside the npm package.

## Run locally

Use Node 22.12 or later on a supported line. From the repository root,
install and compile the client, then run the wire and scripted peer tests.

```sh
npm ci
npm run compile
node --test --test-timeout=12000 test/extend/*.test.cjs
```

For a live exchange set `JAVA_HOME` to the JDK 21 installation and supply the
[stock Maven Central CE 26.10 core JAR](https://repo.maven.apache.org/maven2/com/oracle/coherence/ce/coherence/26.10/coherence-26.10.jar).
The test checks the JAR's SHA-256 before invoking any Java tools.

```sh
export EXTEND_COHERENCE_JAR="$HOME/.m2/repository/com/oracle/coherence/ce/coherence/26.10/coherence-26.10.jar"
node test/extend/live.cjs
```

The test builds and instruments a newer Java model in a temporary directory.
One member owns storage and a dedicated IPv4 loopback proxy. Java seeds a
parcel at composite key 10001 (tenant `shipment`, Long ID 9000000001).
JS recognizes only Asset 8101 v1 and Parcel 8103 v2. CE 26.10 writes version
5 for all three levels of this fresh Java parcel. JS checks the actual
versions and an unedited byte-for-byte round trip, then updates the name
and weight. Java verifies the stored values including the unread department,
intermediate Tracked 8102 and nested Destination 8104.

The Java model, configuration, peer and recorded protocol responses follow
the [Go proof at 88b1e9f](https://github.com/oracle/coherence-go-client/tree/88b1e9fbf9c0253f89db0c7ad96d08bdc6838313/coherence/internal/extend).
The peer here checks the JS client's own null entry. For an optional
three-language exchange, build the classic .NET peer using that proof's
instructions. Set `DOTNET_ROOT` to the .NET 10 installation. Supply absolute
paths for the Go fixture directory and the resulting assembly.

```sh
EXTEND_CLASSIC_HOME="$GO_CLIENT/coherence/internal/extend" \
EXTEND_CLASSIC_PEER="$out/build/bin/ClassicPeer/release/ClassicPeer.dll" \
node test/extend/live.cjs
```

The classic peer reads the JS edit, updates the name and reacquires the cache.
A second JS session observes its edit before Java verifies storage.

## Protocol and lifetime

`node test/extend/readiness.cjs` checks stock CE 14.1.1-0-29, 14.1.2-0-10 and
26.10 with their pinned core JARs. Set `EXTEND_COHERENCE_V10_JAR`,
`EXTEND_COHERENCE_V11_JAR` and `EXTEND_COHERENCE_JAR` respectively.
The unchanged [Go #486](https://github.com/oracle/coherence-go-client/pull/486)
`ReadyPeer.java` and `readiness.xml` start independent storage-backed and
no-storage services on the same member. The client checks v10 unsupported
readiness, v11 true/false, ordinary operations, release/reacquisition and
independent Java readback. Each member must exit normally.
The scripted tests cover invalid selections, redirects, 11 → 10 → 11
recovery, listeners and mismatched response/event versions. Readiness never
enables queue operations or substitutes for listener acknowledgment.

* Each session owns one foreground connection. It offers Messaging 3, CacheService 1
  and NamedCache 11 through 10. Channel zero can use the server's initial v4 factory.
  Open the service channel, ensure the cache, then accept its exact channel
  before using it. The raw POF message codec never uses application bindings.
* Ordinary keys use the existing lossless key serializer. Binary properties
  contain external POF frames. A singleton GetAll returns either no row
  (`undefined`) or a frame for the exact key, including null or integer zero.
  Put and Remove request previous values in the same call using properties
  4 and 2 respectively. A previous Binary can contain a POF null.
* Calls are serialized with a maximum of 16 waiting operations. The default
  ten-second budget includes queueing. Cancellation before dispatch skips the request.
  A lost or invalid reply retires the connection. A mutation sent without a
  confirmed reply fails with `UncertainMutationError` and is never retried.
* Handles share a cache channel by name within one session. Release sends
  a one-way close and retires every alias. Reacquiring preserves data and a
  stale release cannot retire the new handle. Closing one session leaves the
  other usable.

## Native cache operations

[JS #342](https://github.com/oracle/coherence-js-client/issues/342) adds the
[operation checks](operations.cjs) to the same live exchange. The associated
key and partition fixture follow [Python #585](https://github.com/oracle/coherence-py-client/pull/585)
and [Go #466](https://github.com/oracle/coherence-go-client/pull/466).
Use dedicated caches with the stock POF configuration. Frames are bounded
to 16 MiB and each application POF value remains bounded to 4 MiB. The
control message has no external format marker. Keys and values inside Binary
properties carry their external marker. Inline processor operands and filters
use the POF message representation.

| Channel | Requests checked on CE 26.10 |
| --- | --- |
| CacheService 1 | EnsureCache 1, DestroyCache 2 after closing the local cache channel |
| NamedCache 10–11 | Size 1, ContainsValue 3, Put 5, Remove 6, PutAll 7, Clear 8 with optional truncate flag, GetAll 21 |
| NamedCache 10–11 controls | Query 41, Index 42, Aggregate 51/52, Invoke 53, InvokeAll 54, InvokeFilter 55 |

The proxy routes decorated keys with a packed integer partition hint.
Tests use tenant `north` and Long IDs 100 and 200 (type 10004). Java seeds
one key and checks both after a bulk write. JS strips one integer decoration
for response identity checks and retains the full application bytes. Java
also checks a wide Long, a mapped null and updated integer entries.

An entry query and a filtered processor each visit 257 keys with 4 KiB
values, one per partition. Query responses use the entry map at property 5.
Filtered processor responses use property 3. The continuation at property 6
is returned at request property 3. The final reply omits that cookie. Page
sizes depend on the server. The last invocation is deliberately canceled
between fragments. Java must find a nonempty strict subset updated.

[JS #360](https://github.com/oracle/coherence-js-client/issues/360) also uses
`membership.cjs` and independent Java-seeded caches. Query 41 sets property 2 on
every key-only fragment, including those with cookie 3. Its response has format 1
and a Binary collection at property 4. The test records complete type 1000 body
bytes, excluding framing, ACKs and notifications: 257 rows with 4 KiB values
compare full entries with keys, and 257 large keys require multiple fragments.
These are measured sizes, not fixed wire-size or page-size guarantees.

`readiness.cjs` also runs `restricted-keys.cjs` on stock CE14.1.1, CE14.1.2
and CE26.10. Java places a mapped-null key and a survivor in the same partition
as a requested missing key. Restricted scans retain the original InKeySet
entry transfer, validate every value frame and discard it before application
decoding. A deletion during a held initial image requires a restricted repair
before either a key or extracted view may publish. Integer/Long key widths,
null/missing membership and the final storage state have independent controls.
This avoids the server's restricted keys-only candidate-set optimization;
it does not turn arbitrary Java key equality into binary key identity.

A relay holds only the reader while an independent writer removes a key and
adds a Long key mapped to null. Both key and extracted views must withdraw all
resident entries, reject reads during the gap and rebuild exact membership on
a new connection after both filter ACKs. The Java owner verifies the final
storage. Scripted peers check duplicate/foreign keys, malformed collections,
widths, cancellation, local truncate ACK before notification, same-chunk
invalidation and late close before reused-channel acceptance. Every buffered
row is checked against its producing cache/channel/epoch. The deadline bounds
the transfer; consuming a completed image does not acquire a new deadline.

The test also exercises expiry, mapping comparisons, selected and associated
filters, nested aggregators, local tie ordering and ordered indexes. Two
sessions witness the truncate marker. A subsequent destroy returns true to
the initiator and closes the sibling cache channel. The sibling session
must still read another cache. Each connection remembers its most recent
1024 retired channel IDs to isolate delayed lifecycle notifications. A new
acceptance of the same ID takes effect at the acknowledgement, even when
the next notification shares that TCP packet. Unknown channels still fail.

The native profile requires POF for both message and application data.
JSON support would require a compatible proxy, explicit payload selection
and separate type, null and key identity qualification. The current adapter
rejects JSON before connecting.

## Native subscriptions and local state

[JS #343](https://github.com/oracle/coherence-js-client/issues/343) runs
[events.cjs](events.cjs) inside the same stock exchange. A second session
writes while the first observes entry events, server projections, expiry,
typed and encoded readers and continuous views. The operations fixture also
matches an associated key by its full POF value. These cases align with
[Go #469](https://github.com/oracle/coherence-go-client/pull/469) and
[Python #586](https://github.com/oracle/coherence-py-client/pull/586).

On NamedCache 10–11 the native client uses ListenerKey 11, ListenerFilter 12
and MapEvent 13. Request priming starts at v6, the event priming flag at v7
and expiry at v9. The client negotiates v10 only. A zero filter ID is a
placeholder. Only registered positive IDs route to filters. Dedicated
short-lived priming connections preserve full old values and send a refresh
only to the requesting owner. Entry events never substitute for a truncate
marker. NoStorageMembers 56 breaks coverage and retires the connection.

The native reader processes invalidations before application callbacks.
It bounds outstanding event deliveries at 4096 events and 32 MiB of payload.
Overflow causes a gap. Listener changes queue separately with a maximum of
4096 pending changes per cache. Present-key reads wait for their subscription
ACK. Both view filters must be acknowledged on the foreground cache channel
before bootstrap. Reconciliation uses that same channel. After lost coverage
the client withdraws the image and rebuilds from current data. There is no
snapshot or durable event history.

## Secure proxy discovery and recovery

With the same JDK and JAR settings, run `node test/extend/connectivity.cjs`.
It also requires OpenSSL with `req -addext` support. Temporary, self-signed
test certificates and private keys are generated per run and removed with the
temporary directory. The [load balancer and proxy configuration](routing)
match [Go #465](https://github.com/oracle/coherence-go-client/tree/9970a1b7f33818e3fca0c7e088aff347f7d777b7/coherence/internal/extend/testdata).

The first Java member owns storage. A second proxy on a different port
receives priority. The test checks both a direct redirect and scoped typed
NameService discovery, requires mutual TLS, and checks wrong roots, wrong
authority, missing client certificate, wrong cluster, missing service and
rejection of an untrusted Subject. An independent session observes a stored
value while a TCP relay holds the encrypted reply. The writer cancels, the
observer replaces the value, and the same writer handle must read the
replacement after recovery. Java checks storage independently.

The second proxy shuts down gracefully, then a replacement on a third port
undergoes an intentional abrupt stop. Both times the surviving handles must
bind the original proxy in generation 2. The original independent connection
must remain in generation 1. The script checks two normal exits and one
planned SIGKILL. A separate client with active subscriptions must withdraw
its view and clear the front on disconnect, refresh only the remaining
priming owner, rebuild the view and observe a subsequent independent write.
CI runs the Java scripts on every supported Node line.

## Topics

Run `node test/extend/topics.cjs` with the same CE 26.10 JAR and JDK.
The [Java peer](topics/TopicPeer.java) and [three-channel configuration](topics/server.xml)
follow [Go #470](https://github.com/oracle/coherence-go-client/pull/470)
and [Python #587](https://github.com/oracle/coherence-py-client/pull/587).
Each run uses two isolated loopback clusters in sequence.

1. Exchange wide Java Long values in both directions. Drop the subscriber
   socket, rejoin the durable group, compare the exact redelivery and commit.
   Exercise channel order, anonymous delivery, reassignment, old receipts
   after ownership returns, and cross-session destruction.
2. Hold a publisher response at a relay until Java confirms one stored
   message. Cancel the call, open a new publisher and send a distinct
   successor. Java checks the count, order, commits and empty backlog.

Keeping the two network losses separate avoids depending on overlapping
disconnect behavior in a single CE 26.10 process. Both runs also check live
cache access on the original generation and require normal Java exits.
The scripted suite covers service refusal, malformed results, ownership loss
on live TCP, backpressure, ambiguous commit and shutdown. No test requires
the gRPC Topics service.

## Simple queues and deques

Run `node test/extend/queues.cjs` with the same JDK and CE 26.10 JAR.
[QueuePeer](queues/QueuePeer.java) and [server.xml](queues/server.xml)
adapt the exchanges from [Go #471](https://github.com/oracle/coherence-go-client/pull/471)
and [Python #588](https://github.com/oracle/coherence-py-client/pull/588).
The test shares the Java Key registration with the cache exchange.

Each declared queue uses a separate NamedCache 10–11 channel. Invoke 53 runs
MaybePagedQueueProcessor 792 and Peek 846 before use. Only framed false and
a valid peek qualify the name. Verify ordinary and paged caches remain
untouched. QueueKey 840 routes on the boxed Integer hash of the UTF-8 name.
Java verifies storage partitions and signed IDs for both insertion ends.
Offer 845 and Poll 844 return framed system results 841 and 842.

The bounded cache uses 4096 binary units. Both writers observe oversized
offer refusal, then Java polls the surviving entries in order. Java waits
for the actual backing key to expire before either peer checks the next
head. A transparent relay withholds offer and poll replies until Java sees
the effects. Cancel both requests and check the remaining record after
fresh acquisition. Scripted peers additionally control the order of close
notifications and service replies during destroy.


## Native numbered pages

`node test/extend/paging.cjs` uses `JAVA_HOME` (JDK21), the same three JAR
variables as `readiness.cjs`, plus `EXTEND_COHERENCE_V12_JAR` pointing to stock
15.1.1-0-6. All four artifact hashes are pinned in the runner. The independent
Java remote client and XML come from Go PR493 (2eeeff1); the local PagePeer
seeds data and verifies storage after JS navigation. Each run uses fresh ports,
cluster and bounded JVMs, then checks normal exits. No shared fixture is edited.

The proof covers key, entry and value pages, mapped null, duplicate value ranks,
exact full and empty boundaries, forward/backward/page-zero navigation, Integer
versus Long key identity, release, truncate and destroy. An opaque loopback relay
holds a real page reply before caller cancellation, then drops a later connection.
The retained pager rejects continuation and requires explicit page zero. The
installed consumer verifies native pages alongside gRPC v0/v1 POF against
shared stock storage, including associated keys and independent Java readback.
Set `JS_QUALIFIED_PAGES` to an exact accepted handoff for the separate gRPC
numbered-page comparison; `test/consumer/qualified-pages.cjs` pins the eligible
development artifact (CE26.10 build82). Its portable generator preserves levels
3/4/5; the separate stock profile retains its observed 5/5/5. Both require exact
Java future-field readback. Stock 26.10 gRPC ordered numbered pages failed the pilot;
no retry or inference from native support enables them.

Scripted controls validate the returned LimitFilter, structured member cookie,
complete raw value frames, duplicate full key identities, bounds, queued admission,
cancellation and buffered lifetime. Ordinary Query41 transfers, InvokeFilter and
restricted InKeySet compatibility remain separate. These pages have weak ties and
no snapshot or reconnect continuation guarantee. GH290's original raw keys-only
publication verifier and all release holds remain independent.
