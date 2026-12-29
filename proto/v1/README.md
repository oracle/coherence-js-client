# Internal v1 protocol definitions

These six UPL-licensed sources are copied from the root of the published
`com.oracle.coherence.ce:coherence-grpc:27.01-20261228.161759-78` JAR.
Only trailing whitespace and final newlines were normalized.
Keep them together when updating. The proxy and common definitions describe
the bidirectional stream. The other three protocols supply its typed payloads.
Well-known imports come from the installed protobuf loader.

The internal [transport](../../src/v1/transport.ts) loads these files from the
npm package only on first use. It keeps int64 fields as decimal strings and
uses bigint to allocate request IDs. The v0 cache bindings continue to use the
existing generation script.

## Behavior

- Each lazy stream for a session, service, scope and format shares the session's
  gRPC channel and credentials. Each stream sends Init with desired and minimum
  protocol 1. A failed negotiation affects that service alone. A status such
  as UNIMPLEMENTED can also indicate a rejected serializer. No service or
  format fallback is attempted.
- Every operation has a separate deadline and optional AbortSignal. The
  session's ready timeout bounds Init. Other call options apply when opening
  the stream. Only a matching Complete or Error terminates an operation.
  ID-zero events are dispatched by proxy ID within that stream. Heartbeats
  are separate from replies.
- The transport admits up to 256 pending requests per stream. It limits queued
  encoded requests and retained unary response payloads to 16 MiB combined.
  Writes respect backpressure. Multi-response handlers consume each message
  synchronously without a second row queue.
- Cancellation removes queued work and retires dispatched request IDs locally.
  The wire protocol has no per-request cancellation frame. The server may
  already have applied a mutation. Stream loss rejects all outstanding calls
  without replay. A fresh lookup opens a new generation and resources must be
  ensured again. Session shutdown cancels streams before closing the channel.

The [queue and deque API](../../README.md#queues) keeps live handles by
scope and name. After a peer destroy, an existing QueueService may still
return the retired ID. New acquisitions switch to a fresh subChannel.
The old one drains its remaining handles and pending replies. A lifecycle
event alone never completes an operation.

The [topic API](../../README.md#topic-publishers) opens independent
TopicService calls for the topic, each publisher and each subscriber on
the session channel.
It waits for a correlated terminal before interpreting the publication
result. Server error slots and unreported suffixes retain their input indexes.

[Subscribers](../../README.md#topic-subscribers) use EnsureSimpleSubscriber
and SimpleReceive. Only a completed empty receive can trigger another read.
A lost stream retires its subscriber. CommitPosition requires the delivery's
channel and exact PagedPosition. A lifecycle notification cannot acknowledge
a commit or close. DestroySubscriber targets the child proxy by ID while
DestroySubscriberGroup targets a group by name on the topic.

The bindings are internal. Public cache APIs keep using v0. The
[Java interoperability checks](../../test/conformance/README.md#v1-service-transport)
exercise both public formats. Each stream negotiates the session format,
including child streams and replacement streams after a peer destroy.
Only application values use the session serializer. Requests, replies,
positions and lifecycle events keep their protobuf encoding.
