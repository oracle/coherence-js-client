# Local readers and continuous query caches

Use a [near reader](README.md#near-caches) for repeated key lookups. A miss
goes to the server. Eviction is normal, so the resident keys cannot answer
a query about the whole cache. For local membership, size and iteration over
a filtered result, use a [continuous query cache](README.md#continuous-query-caches).
Choose `cache.keyView(predicate)` to keep matching keys alone or
`cache.view(predicate)` to retain values too. For a derived result use
`cache.projectedView(predicate, project)`. Each rejects reads during recovery
and fails if it cannot retain the complete result within its limits.

## Ownership and event coverage

Every call to `cache.near()` or `cache.encoded().near()` creates a reader
with its own memory limits, expiration, in-flight work and counters. Typed
reads decode independent values. Encoded reads return immutable POF frames.
A reader can close while another reader or a view keeps working on the same
cache. Both APIs are read-only. Send writes through the backing cache.

By default readers on the same handle share an acknowledged all-entry subscription.
Even a key with no resident value needs event coverage while a read is in
flight. Lite events suffice to discard an entry or a pending load. Full
events requested by another subscriber still cause invalidation. Changing
delivery modes can interrupt coverage, so affected readers clear their
entries and stop admitting results before the unsubscribe leaves the client.
A failed replacement requires a confirmed rollback or fresh registration.
Closing a reader during reconnect removes it from the set to restore.

With `mode: 'present'` or `'auto'`, reserve the key first, wait for its
lite listener ACK and then load it. Each reservation belongs to a single
fill and the row it admits. Failed loads, misses, evictions, local expiration
and invalidations retire that membership. A slow unsubscribe can cause new
reads to bypass admission until capacity returns. An event during a fill
prevents retention of the result. After a gap, cold reads acquire fresh
coverage. Synthetic events invalidate rows too, since they can indicate
expiry. Automatic mode currently selects present-key invalidation.

## Membership tracking

The keys-only view subscribes to deletes and departures (mask `0x14`), then
inserts and arrivals (`0x09`). Both requests ask for lite events. The client
ignores any extra value payloads from a shared full subscription. After both
acknowledgements it loads keys, then rechecks membership for keys that changed
during the scan. All repairs and reloads use filtered key queries.

## Local projection

A projected view uses the value view's two subscriptions. Deletes and exits
request lite values (mask `0x14`). Inserts, arrivals and changes within the
predicate request full values (`0x29`). Events queue keys for reconciliation.
The view projects matching rows from filtered entry queries, including the
initial scan and any replacements. It never infers membership from the
projection or from a missing event value.

The callback runs serially on the JS event loop and can be called again for
the same entry. Avoid side effects and mutable external state. The session
codec must reproduce each non-null result with deep strict equality. Failure
rejects creation or resets an open view with cause `projection`. Recovery
rebuilds from a fresh scan under the existing retry and time limits.
A later read decodes a fresh copy. Projection can reduce resident memory.
It still requires source bindings and full source traffic. For transformed
listener events alone, see `cache.listenProjected`.

## Local changes

Subscription replay and delivery share the same publication boundary. A new
reader during repair sees the old committed rows first. After all chunks pass
validation, the view queues changes for clean keys together with the commit.
A key changed again during the request keeps its old row until a clean repair.
A reader joining during recovery starts with the replacement image.

Each queue charges one slot per row or marker and the lengths of the key
identity and both retained value frames. The queue holds references to
immutable frames. Only the consumer runs the decoders, with a generation
check before delivery. Aborting, failing or overflowing one subscription
discards its backlog without disturbing the other readers.

For individual server events use a map listener. A local delete can mean a
predicate exit, expiry or removal. Reconciliation can skip intermediate
states. See [local change subscriptions](README.md#local-change-subscriptions).

## Local projection indexes

Each [local projection index](README.md#local-projection-indexes) groups
keys by the exact encoded result within one generation. A null projection
has its own bucket. The client charges each row's key identity and projected
bytes, even when multiple rows share a bucket. It checks the final size
after excluding re-dirtied keys and accounting for deletions. The view then
updates surviving indexes and queues changes in the same synchronous commit.

Creating or reading an index uses no server resources. A lookup rechecks
the index after encoding the probe and decoding each key because application
code can invalidate the generation. A gap discards every bucket. Rebuild
explicitly from the next ready image. Use `cache.addIndex()` separately
when the backing service needs an index for server queries.

## Selection, extraction and writes

Local `select` works on one detached image and checks the generation through
the last callback. For projected and extracted views, range lookups sort
distinct non-null buckets on demand. A change to the set of buckets invalidates
the sort order. Exact equality still compares the encoded frames.

An extracted view subscribes to lite exits and transformed upserts. The
initial load and each repair run a filtered ExtractorProcessor. On v0 a
bounded companion key query checks membership before publication. Missing,
unexpected or duplicate keys discard the batch. This protects against silent
partial processor responses. The extra query can observe a concurrent change
and trigger recovery.

Only `writableView` exposes guarded single-key set and delete operations.
A value predicate could stop matching as a result of a write. The writable
form therefore requires a predicate built from key extraction, constants
and logical combinations. One composite processor checks the decision
and applies the conditional mutation on the owner. Local visibility still
depends on the ordinary event and repair path. Closing a view leaves the
backing cache usable.
