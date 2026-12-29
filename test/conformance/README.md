# JavaScript conformance

[JS #217](https://github.com/oracle/coherence-js-client/issues/217) supplies the
Node peer and an independent Java baseline. The [joint job](https://github.com/oracle/coherence/issues/219)
pins client revisions and rotates JavaScript, Python and Go. A passing JS matrix
alone does not establish joint interoperability.

## Reproduce a matrix job

Use Node 22.12 or later on the 22, 24 or 26 lines, JDK 21, Python 3.10+,
Bash and Docker. From the JS client root, build the client and select a version
from the same metadata as CI.

```bash
npm ci
npm run compile
curl -fsSL https://repo.maven.apache.org/maven2/com/oracle/coherence/ce/coherence/maven-metadata.xml \
  | python3 bin/coherence-ci-versions.py
```

Check out the shared [Java TCK](https://github.com/oracle/coherence/tree/a2163b9e3d960a980196788d77a8d71c0c643625/prj/test/functional/grpc-client-tck)
at the immutable revision below. The example uses the mainline tag. Replace it
with a resolved gRPC release to run another job.

```bash
set -eo pipefail
tck=$(mktemp -d)
git -C "$tck" init -q
git -C "$tck" remote add origin https://github.com/oracle/coherence.git
git -C "$tck" sparse-checkout set prj/test/functional/grpc-client-tck
git -C "$tck" fetch --filter=blob:none --depth=1 origin \
  a2163b9e3d960a980196788d77a8d71c0c643625
git -C "$tck" checkout --detach FETCH_HEAD
export COHERENCE_VERSION=27.01-SNAPSHOT
bin/coherence-ci-server.sh pull
bin/conformance.sh "$tck" | tee conformance.jsonl
```

CI resolves stable patches numerically at runtime and pulls the exact tags from
`phx.ocir.io/odx-stateservice/coherence-ce` anonymously. The existing tests run
the official image with the plaintext, TLS and discovery configurations.
The additional checks take the JARs from that same local image and start two
loopback JVMs with separate proxy and storage roles. Only those JVMs use the
test mappings and counters. The 14.1.1 line has startup coverage only.

For a local run with a Maven classpath instead of Docker, follow the [S2
classpath instructions](../pof/README.md#measuring-binary-pass-through).
Use an absolute classpath containing one release and include its JSON and gRPC modules.

```bash
fixtures="$tck/prj/test/functional/grpc-client-tck/fixtures"
node test/pof/verify.js < "$fixtures/pof/manifest.json" > "$tck/js-frames.json"
env -u COHERENCE_VERSION python3 -B test/conformance/matrix.py "$fixtures" /path/to/cp.txt
```

### v1 service transport

The matrix runs a separate pair of JVMs with the stock cache and topic
mappings and the unchanged [Python #412 Java peer](https://github.com/oracle/coherence-py-client/blob/df60c9951cc52794f28d2b36a906fee3efd3d9f9/tests/fixtures/messaging/MessagingPeer.java).
Append `--messaging-only` to the Python command above for this check alone.
The JS peer uses the [packaged v1 protocols](../../proto/v1/README.md) and
emits one `messaging` record per format. The public JS cache and S4 adapter
continue to use v0.

| CE line | FIFO, paged queue and deque | Topic publisher and subscriber |
| --- | --- | --- |
| 14.1.2 | Bidirectional | Init must return FAILED_PRECONDITION when the service is absent |
| 15.1.1, 26.1, 26.10, 27.01-SNAPSHOT | Bidirectional | Bidirectional on channel 0 with explicit commits |

Each JSON and POF session compares concurrent v1 reads with v0 writes,
exchanges strings with Java and verifies cache reuse. JS distinguishes empty
polls from false, zero and empty strings. A conflicting queue kind must fail
without retiring the original queue. After an acknowledged offer, the client
closes the queue stream and ensures by name on a new stream. The value must
be present exactly once. The topic checks compare positions in both directions
and verify zero remaining messages after committing to a durable group.

For both formats, `publisher` records exact positions for one batch and two
concurrent single calls on fresh topics. Java creates a group before each
publication and checks the values, order and positions on channel 0.
Separate checks exercise channel 1, publisher close with a live sibling,
local release, a second session destroying an active topic and same-name
reacquisition. The test also cancels the real topic stream after the first
acknowledgement and verifies both positions after explicit reacquisition.
A queue marker and cache reads verify isolation even when
TopicService negotiation fails. Scripted transport tests in
`test/topic-tests.js`
cover partial acknowledgements, backpressure, terminal errors, cancellation
and delayed lifecycle events independently of live capacity.

For both formats, `subscriber` records the Java publisher's two positions,
the redelivered position, channel count, group count and final remaining
count. JS creates two durable groups before publication. Java verifies one
remaining after the first commit and zero after JS loses the subscriber
stream, rejoins and commits the second delivery. The other group must
still see both original positions. Two workers check disjoint channel
ownership followed by reassignment. Additional cases cover anonymous
delivery, explicit heartbeat, blocking and empty reads, cancellation,
release and group deletion. CE 14.1.2-0-10 stops at the shared TopicService
negotiation check. Scripted tests cover ambiguous and rejected commits.

Each record lists FIFO, paged queue and deque in `recovered`. Java
drains two JS offers in order, then JS drains two Java offers. For deques,
both clients insert and remove at opposite ends. Local release preserves
pending items. Pre-cancelled mutations leave the queue unchanged.
A second session destroys the queue, recreates it and writes a new marker.
The first must receive the destruction event,
reject the old handle, read the marker from a new handle and exchange an empty
string in reverse. A sibling retains its zero marker on the original stream.

Two JS sessions also interleave head and tail offers, then race to remove
one remaining element. Exactly one reader must receive it. After a confirmed
head offer, the test cancels the real gRPC call. Explicit reacquisition must
open a new stream and return the retained item exactly once.

The `portableMessaging` record comes from a fresh cluster running the
[unchanged Python #424 Java peer](https://github.com/oracle/coherence-py-client/blob/30aa7e4d14e3e55d32c2989a5959e77a11de7790/tests/fixtures/messaging/PortableMessagingPeer.java).
For each supported service, Java sends Integer 1, Long 1, false, an empty string
and a v2 Account. The JS v1 reader changes the balance from 9007199254740993
to 9007199254740994. Java verifies the types, order and retained EUR currency.
A session without the registration must fail to peek at the Account without
removing it. On topics the same decode error retires the subscriber. A registered
reader rejoins the group and commits the redelivery at its original position.
Java checks the return batch on a fresh topic. Both peers compare all five
positions in each direction and check that no messages remain for the group.

These checks use plaintext and the default scope. Automatic replay and
multichannel ordering are outside their scope.
The standard plaintext and TLS cycles also cover public FIFO and deque
operations, including distinct Integer and Long values on a POF deque,
and read a v0 write over a v1 cache stream.

### Ordered indexes during partition transfer

The matrix also starts a fresh pair of storage members using the S2 mappings,
following [Go #193](https://github.com/oracle/coherence-go-client/pull/193).
The first member serves gRPC and initially owns all partitions. Before the
second member joins the services, the JS client seeds four independent caches
for every JSON/POF client and Java/POF storage combination. One retains its
ordered Account balance index, one removes its last index, one runs a single
unindexed equality query, and one receives only writes.

While partitions move, the client repeatedly checks the exact equality and
range key sets on the retained caches. Each query series must span a primary
transfer commit notification on its service. The `index-transfer` record
also counts calls whose interval contains a notification. That count is
diagnostic because delivery and client scheduling vary.

Both members must agree for one second on the primary, distinct backup and
version of every partition on both services, with 129/128 primaries. The
runner checks that ownership is unchanged at the end. After the join it
installs the missing indexes and checks the owned and unscoped index views
on each member. A JSON observer reads EXPLAIN and TRACE on the same cache.
For POF clients, [native plans](../pof/README.md#ordered-indexes) must agree
with the JSON plans by partition and step. The original client independently
checks exact keys for equality, range, an update and removal.

After ownership settles, [14 fresh caches](balanced-indexes.js) exercise
identity and owner ranges and a Long balance equality on both storage formats.
Each JVM selects five primary keys and verifies them using a partition filter.
Natural and Safe ordered indexes and an unordered balance control must reduce
ten candidates to six, then seven and eight as each owner receives an update.
Without the index, all ten candidates reach the scan. The `balanced` list
records the verified caches. No transfer exception applies to these cases.

[Java #244](https://github.com/oracle/coherence/issues/244) can leave the
original member's unscoped view partial after last-index removal or an
unindexed read. Only the four affected `TransferControl` class hashes in
[`transfer.py`](transfer.py) permit this outcome. Both owned views must be
complete and the residual scan must match the original owner's key count
and matching rows exactly. `knownIssue244` counts affected caches. Other
bytecode requires complete indexes and zero residual scans while indexed.

To run just this regression and require direct lookups on every build, use
the same pinned fixtures and a complete classpath from one CE build.

```bash
env -u COHERENCE_VERSION python3 -B test/conformance/matrix.py \
  "$fixtures" /path/to/cp.txt --transfer-only --strict-index
```

## Invoke a peer from the joint runner

The [S4 v1 contract](https://github.com/oracle/coherence/issues/219#issuecomment-8110922453) used here has SHA-256
`f893d54696944c7536bb0e99b48b4847b1804cf7ddf047d3a747e9a7666b2176`.
It is separate from the S1 1.1.0 wire manifest with SHA-256
`dfff94c06b9dc453cb5e7ffbdc80435aeb95841a749d1aa83bb58c6ebdda3c19`.

Use a checkout at the revision being tested. The peer reads the revision
with `/usr/bin/git` on Linux and macOS or the standard Git for Windows
installation in `C:\Program Files\Git\cmd`. Run `npm ci` and `npm run compile`
once. For each role, start a separate process using the plaintext proxy in the
default scope. Use a fresh cache named `pof-s4-<runId>-scores` or
`java-s4-<runId>-evolution` (letters, digits, hyphen and underscore). The prefix
selects the S2 storage service independently of the client serializer.

```text
node test/conformance/peer.js HOST PORT CACHE json|pof writer|reader|subscriber
```

The role is a label. Rotate the roles by starting new processes on the same
cache. The coordinator owns the cache lifetime. Start with `hello` and wait
for each reply before writing the next UTF-8 JSON line. Here is a JSON reader
that subscribes, opens a CQC and waits for an update from another process.

```jsonl
{"id":"h","op":"hello","args":{"contractVersion":1,"protocol":"v0"}}
{"id":"s","op":"subscribe","args":{"subscriptionId":"scores","view":true,"filters":[{"id":20,"mask":20,"lite":true,"predicate":{"kind":"greaterThan","threshold":10}},{"id":41,"mask":41,"lite":false,"predicate":{"kind":"greaterThan","threshold":10}}]}}
{"id":"e","op":"events","args":{"subscriptionId":"scores","generation":1,"afterSequence":0,"waitMs":4000}}
{"id":"v","op":"snapshot","args":{"subscriptionId":"scores"}}
{"id":"c","op":"close","args":{}}
```

Each response carries the request ID, elapsed whole milliseconds (`ms`),
`ok` and either `result` or `error` with `code`, `phase` and `message`. There is
no startup banner. The first reply identifies the actual JS and Node versions,
Git revision, fixture and capabilities. Only gRPC v0 is supported. Use unique
nonempty request IDs. An optional top-level `deadlineMs` (1–120000, default
15000) bounds the command. Choose a longer deadline than the event wait.
An invalid operation or arguments produce a correlated error and leave the
peer usable. Malformed framing or missing IDs exit nonzero with a diagnostic
on stderr. A timeout flushes an error and retires the process with nonzero
status. End with `close` and check exit status zero.

### Values and operations

- Use string keys. JSON scores are safe integers. POF roots are explicit,
  e.g. `{"root":"Integer","value":12}`, `{"root":"Long","value":"9007199254740993"}`,
  `{"root":"Boolean","value":false}` or `{"root":"String","value":"Ada"}`.
  Present nulls use `value:null`.
- `get {key}` reads the backing cache. `nearGet {key}` uses the bounded near
  cache attached during subscription. Lookups return `{present,value?}`.
  `put {key,value}` and `remove {key}` return `{previous,presenceSource}`.
  v0 can collapse an absent previous value and a stored null. By default
  `previous` is `{"present":null,"value":null}` in that case and the presence
  source is `unavailable`. Set `args.preflightPresence:true` **only** during serialized
  writes without expiry. This adds a separate existence check and reports
  `preflight-serialized`. It provides no atomicity across RPCs.
- `query {predicate}` reads fresh filtered entries from the server. Use the
  predicate above or `{"kind":"always"}`. Both query and CQC snapshots return
  detached `entries` with `key` and `value` sorted by UTF-8 key bytes.
- POF Account v2 uses
  `{"typeId":10002,"version":2,"fields":{"owner":"Ada","balance":"42","currency":"EUR"}}`.
  For evolution send `editAccountV1` with
  `{"key":"a","typeId":10002,"readerVersion":1,"patch":{"balance":"43"}}`.
  The editor uses a separate v1 session, writes the same decoded object and
  reports only v1 fields and its retained data version. Verify currency with
  a separate v2 reader. Balances are signed int64 decimal strings.

### Barriers and recovery

- One active subscription per role process. Register the two S3 filters in
  order. The response waits for acknowledgements and, with `view:true`,
  initial view readiness. Use `snapshot {subscriptionId}` for the local
  image and its `state` and logical `generation`. A snapshot never
  substitutes a backing query. Recheck within a deadline after writers stop.
- `events` returns `events` and `nextSequence` for the requested generation.
  Each record includes the filter ID, mask, lite flag, event type and key.
  Only full records include old and new presence. An empty wait keeps the
  cursor. The peer retains up to 1024 events each in the last eight generations.
  An expired cursor produces `CURSOR_EXPIRED`. Use same-key markers to check
  delivery, including removals, independently of listener acknowledgements.
- Send `interrupt {subscriptionId}` to stop the dedicated v0 stream shared by
  the listener, near cache and view. Wait for the interruption response, write
  through another process, then send `resume {subscriptionId}`. This releases
  the reconnect gate and waits for replacement ACKs and a fresh view if
  requested. Start the new generation at sequence zero. Old evidence remains
  readable until expiry or `unsubscribe {subscriptionId}`, which also detaches
  the local view and near cache. An unexpected stream gap invalidates evidence.
- The adapter exposes no optional held-command barriers, raw wire bytes or
  ACK UIDs. The independent S2 measurements below capture wire and conversion
  evidence. See [scenarios.py](scenarios.py) for the complete runner sequence.

## Evidence

The job saves JSON Lines as a per-Node, per-release artifact. Check the exit
status before treating any partial output as a pass. The environment record
identifies the client revision, Node version, fixture revision and manifest
digest, CE core and its digest, the selected tag and the image digest when available.

- Four score scenarios exercise JSON and POF with POF and Java storage. Separate
  processes run the client roles. Java and JS alternate mutations and compare
  direct reads, a server-side filter, the near cache and a local CQC. All eight
  S3 transitions use same-key markers. A disconnected subscriber must recover
  the value written by Java during the gap.
- Two POF evolution scenarios run on the two stores. Java v2 writes Ada, 42,
  EUR. The JS v1 peer edits the decoded object in place. Java and a JS v2
  reader check 43 and EUR. A JS writer and Java reader also exchange an exact
  long beyond the JavaScript safe integer range.
- Thirty S2 records report five CRUD and bulk operations for each storage
  service and each of typed POF, framed POF and JSON. Both JVMs reset counters
  before each operation. Only these isolated measurements test Account codec
  pass-through. A matching POF path must have zero application hooks. Conversion
  paths must show the required hooks. Exclude keys, filters, events and fixture setup.
- Four stress cases combine a public listener with near and CQC reads. Each
  scans 320 entries, checks ten bounded bulk calls and one RPC for 32 hot reads,
  and interrupts the listener stream three times. A retired iterator must fail,
  reads must never expose a partial view, and exits, entries and deletions must
  converge to a fresh query. Metrics include configured limits, RPC counts,
  recovery times, listener cleanup, peak process RSS and event-loop delay.
  The enforced budgets cover resident encoded data. RSS includes Node and the
  transport and is reported separately.
- Two `json-lists` records check JSON arrays against Java and POF storage.
  Independent sessions check single and mixed bulk reads, previous values,
  removal, full key and all-entry events, standalone lite events and near-cache
  invalidation. Same-key scalar updates check that the listener is still active.
  A separate POF read verifies the stored list even if a write fails to return
  the previous value.

### JSON list results

[Coherence #233](https://github.com/oracle/coherence/issues/233) affects conversion
of POF lists back to JSON. The five affected image digests in
[`json-lists.js`](json-lists.js) can report `status: "known-issue-233"` with
`ok: false` on POF storage without failing the job. This requires the complete
observed failure pattern, including omitted bulk rows, lost full events and a
stale near-cache hit. Java storage, lite delivery and subsequent scalar updates
must still work. Any other failure fails the job.

New image digests and local Maven classpaths require `status: "passed"` on both
stores. To run just these checks against a running split S2 fixture, point
`COHERENCE_SERVER_ADDRESS` at its plaintext proxy and run
`node test/conformance/json-lists.js` with `CE_IMAGE_DIGEST` unset.
