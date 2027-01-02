# Choosing a Coherence transport

Keep existing `new Session(options)` calls for gRPC. The default cache client
uses JSON and the v0 service. You can opt into POF, v1 or both independently.
For native Extend, open a **separate** session with
[`Session.connect`](README.md#choosing-a-session-transport), `transport: 'extend'`,
`format: 'pof'` and the address of the Extend proxy. Use verified TLS outside
numeric loopback. The application can keep all three sessions open at once.

## Installed cache profiles

The npm consumer runs on Node 22, 24 and 26 against stock **Coherence CE
26.10 build 123790**, JDK 21. Each deployment has one POF storage member,
a gRPC proxy and an Extend proxy on different loopback ports. The first
member disables gRPC ProxyService v1. A fresh member enables it for the
second run. Both serve gRPC v0.

| Session | Service and format | What the installed application verifies |
| --- | --- | --- |
| Default gRPC | NamedCacheService v0, JSON | Reads a Java string and exchanges string values with Extend. Stays usable after both POF sessions close. |
| Explicit gRPC POF | v0 on the first member, ProxyService v1 and CacheService 1 on the second | Shares records, keys, events and cache lifecycle with Extend. An explicit v1 request on the first member returns UNIMPLEMENTED. |
| Native Extend | Messaging 3, CacheService 1, NamedCache 11–10, POF | Uses the same caches as gRPC. Cache readiness requires the currently negotiated v11 channel. An interrupted write reports uncertainty and a later read can rebind with reconnect enabled. |

The mixed test checks a newer Java parcel with older JS readers, including
an unread intermediate type and a nested future field. Java reads the final
object. Both POF readers distinguish absent, null and zero. They keep
Integer 42 and Long 42 separate and preserve two associated keys in one
tenant. Each provider observes the other's update with old and new values,
filters entries, returns an exact wide Long sum and sees peer deactivation.

## Connection loss and mutation outcomes

`UncertainMutationError` means a cache mutation may have taken effect without
its confirmation reaching the caller. Its `cause` is the original error; gRPC
status codes remain available through `code`. Inspect storage or use an
application-specific reconciliation policy. The client does not replay the
mutation or switch transports. Multi-entry operations can have partial effects.

Local validation, readiness refusal, and v1 work canceled while waiting for
Init, Ensure or writer admission remain ordinary failures. After v1 writer
handoff, cancellation, deadline, malformed replies and stream loss are uncertain.
A matching v1 Error is reported as a remote rejection; it does not imply rollback.
For v0, grpc-js exposes successful serialization before transport handoff, but
no public outbound-payload/trailer evidence. Classification is conservative:
a failure after that boundary is uncertain, including a remote failure. This
is not proof that bytes reached the server. Known expired calls and serialization
failures before handoff are ordinary failures. Native Extend retains its existing
conservative treatment after a possible socket write, including TLS buffering.

A session connection event reports connectivity, not subscription coverage or
view readiness. On a gRPC channel disconnect, all affected near readers and
views withdraw before public listener reset callbacks. Stream-only gaps remain
local to their owner. Active subscriptions need fresh acknowledgments and views
need a fresh image on that generation. There is no durable event replay or
snapshot guarantee. Existing gRPC v0 JSON defaults, readiness/request timeouts,
fail-fast behavior and caller call options remain unchanged.

## Additional profiles and limits

The following checks have their own deployments. A successful cache call
does not establish messaging, security or storage support.

| Profile | gRPC | Native Extend on CE 26.10 |
| --- | --- | --- |
| Events and local reads | Key and filter listeners, near caches and continuous views on v0 and v1 | NamedCache 10 listeners, priming, near caches and views. Wait for subscription acknowledgments before filling. Coverage loss invalidates local state. No durable event replay or snapshot guarantee. |
| Routing | Existing direct and NameService routes, plaintext and TLS tests | Direct or scoped NameService v1, bounded redirect, verified TLS and mutual TLS. Discovery uses a separate cleartext connection. |
| Queries | Cache queries and aggregations. Continuous aggregation requires a separate CacheService 2 stream and a compatible server. | Bounded NamedCache 10–11 transfers on the original channel, with keys-only full membership scans, bounded entry transfers for restricted keys/repairs, and buffered-row lifetime checks. No continuous aggregation or resumable ordered cursor. |
| [Topics](README.md#native-extend-topics) | ProxyService v1, JSON or POF. CE 14.1.2-0-10 rejects Topics. | Separate Messaging 3, TopicService 1 and NamedTopic 1 connections with POF. Commit the original delivery while assigned. No seek, head or tail queries. |
| [Queues](README.md#native-extend-queues) | ProxyService v1, JSON or POF, FIFO, deque and paged queue | Only explicitly declared, indexed simple Java FIFO and deque caches with POF. Verify nonzero expiry independently. No paged queues or queue readiness. |

The wider gRPC checks use CE 14.1.2-0-10, 15.1.1-0-6, 26.1.0-0-0, 26.10
and the development line 27.01-SNAPSHOT. CI resolves the current stable
patches on those release lines. The snapshot can change. The installed
mixed test pins the 57 CE 26.10 classpath artifacts separately.

## Migrating a workload

1. Check that both proxies route to the intended service and cache. Register
   the same POF type IDs, key widths and association rules on both paths.
   Validate real data with Java before moving writers. The JSON check above
   covers strings only.
2. Check `session.transport` and `session.capabilities.operations` for local
   support. `configuredCacheProtocol` reports the gRPC choice. Native
   `negotiated` describes the current connection and `negotiatedTopics`
   requires a live topic. Deployment eligibility remains unknown. Expect
   `UnsupportedOperationError` for unsupported native operations.
3. Use `release()` to drop aliases locally. Reacquire through the session.
   Reserve `destroy()` for deleting shared data. A native peer channel close
   retires the handle without proving which action closed it.
4. Close each session explicitly. Never switch providers to retry an
   uncertain mutation. In the installed test, gRPC observes an applied
   Extend write before its reply reaches JS. After cancellation, gRPC writes
   a newer value. The recovered Extend handle and Java both see that value.
   The reverse check holds each gRPC protocol’s reply until Extend observes
   the write, cancels that call, then verifies a newer value through the retained
   gRPC handle and Java. The fixture observes physical disconnection before
   issuing the next fail-fast read.

## Reproducing the qualification

From a clean checkout with Node, npm, Maven and JDK 21, set `JAVA_HOME` to
the absolute JDK path and run
`npm ci`, `npm run compile` and `bash bin/test-installed.sh`. The script
packs the client, installs the tarball with TypeScript and matching Node
types in a temporary application outside the repository, checks declarations
and runs both members in sequence. It checks installed bytes, loaded module
paths and Java provider origins. The [native fixtures](test/extend/README.md)
cover the additional profiles independently. This procedure creates no
release or registry publication.
