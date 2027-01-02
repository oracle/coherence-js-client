# Native POF checks

The [native POF guide](../../POF.md) lists supported and unsupported builders,
result types and the verified conversion paths.

Run `npm ci` and `npm run compile` from the JS client root. The offline checks use
[the Java S1 1.1.0 manifest](https://github.com/oracle/coherence/blob/a2163b9e3d960a980196788d77a8d71c0c643625/prj/test/functional/grpc-client-tck/fixtures/pof/manifest.json)
from [oracle/coherence#225](https://github.com/oracle/coherence/issues/225).
The pinned SHA-256 is `dfff94c06b9dc453cb5e7ffbdc80435aeb95841a749d1aa83bb58c6ebdda3c19`.
The verifier checks the full SHA-256 digest before generating frames from the semantic inputs.
Set `S1_MANIFEST` to the local `fixtures/pof/manifest.json` from the Java gRPC client TCK.

```sh
node_modules/.bin/mocha test/pof*-tests.js --exit
node test/pof/verify.js < "$S1_MANIFEST" > js-frames.json
```

The verifier checks the 49 original wire vectors, five invalid inputs, the composite key,
the v1 edit of a v2 Account and all seven Java typed-property cases in S1 1.1.0.
It compares 12 control fields from actual gRPC requests with the Java frames and emits
the original 49 frames for independent Java decoding.

The verifier and `test/pof-values-tests.js` independently check that `PofFrame`
preserves all 358 Java frames (49 original, 7 portable, 44 control, 18 query,
22 aggregation, 21 processor, 22 vector, 31 path, 9 comparator, 5 range, 9 key identity,
66 future, 12 type, 22 uniform, 7 association, 7 hierarchy and 7 recorder fixtures) and rejects the five invalid cases.
Structural forwarding is independent of support for typed application values.

[RecorderFixtures.java](RecorderFixtures.java) and [its seven frames](RecorderFixtures.hex)
come unchanged from [Python #409](https://github.com/oracle/coherence-py-client/tree/1ea6770fd2c8a8620fd421fead2052e3dd66d4a4/tests/fixtures/pof).
The hex file has SHA-256 `37556e510f673ee81c42695c5056835150dc5934385ffaa136eecb1aae4c8b08`.
Java regenerates both requests and five result cases on each release.
The results exercise nested steps, empty plans and all four partition encodings.

[HierarchyFixtures.java](HierarchyFixtures.java) and [its seven frames](HierarchyFixtures.hex)
come unchanged from [Python #408](https://github.com/oracle/coherence-py-client/tree/e28219b304285ad97482f7b5dfb72337c089b2ae/tests/fixtures/pof).
The hex file has SHA-256 `028e78900abfa2a5acf0c2dd3bda6010f7ef374ca008648a24832e2c3837486b`.
Each CE run regenerates the frames and gives Java the three edits produced
by [hierarchy.js](hierarchy.js). Two [live sessions](hierarchy-live-tests.js)
exchange the old and new schemas on POF storage and inspect the stored frames.

[FutureFixtures.java](FutureFixtures.java) and [its 66 frames](FutureFixtures.hex)
come unchanged from the [Python Java fixture](https://github.com/oracle/coherence-py-client/tree/16862ed56c6f4d663099dcb99c6155f8bce73b4e/tests/fixtures/pof).
SHA-256 of the hex file is
`d7ebdeda3ab1970c5e2a8053f687f1b904ca551da93f2e73148d8b3cb6c17165`.
The conformance runner regenerates every root and Account v3 frame, then
Java reads all 33 results from [future.js](future.js). The JS v2 reader
changes 42L to 43L and retains version 3 and the exact bytes of property 3.
Rebuilding each v3 record from its typed root must produce the same bytes
before Java checks the balance and the decoded value of property 3.

[Typed value tests](../pof-tagged-tests.js) decode and re-encode all 66 frames
and bind the new fields explicitly to Account v3. The [live suite](tagged-live-tests.js)
checks the eight Java Character, BigDecimal, Object[] and sparse cases against
both POF and Java storage. It verifies single and bulk reads, exact encoded
frames and overwrite results. The three raw interval cases use POF storage.

[UniformFixtures.java](UniformFixtures.java) and its [22 frames](UniformFixtures.hex)
come unchanged from [Python #403](https://github.com/oracle/coherence-py-client/tree/802283090607261fac1620f2141b812b3bc1bb35/tests/fixtures/pof).
The SHA-256 of the hex file is
`3b09e5ce6cf71033af94934d0e4c7f61fce364a0ebf7abdf60a920061262cb92`.
The [JS tests](../pof-uniform-tests.js) construct every value independently,
including the tagged fallbacks for nullable data. Java reads each edited v3
Account from [uniform.js](uniform.js) and checks its balance and future field.
Live checks compare exact POF storage frames and the typed contents of
individually tagged containers returned by Java storage. An additional map
checks that Character keys survive conversion.

[TypeFixtures.java](TypeFixtures.java) generates and reads another
[12 frames](TypeFixtures.hex), SHA-256
`195ca3c07339596b3ea190c8b3770f186caaa03e48f77439f547a9221565677c`.
They cover primitive bounds, signed int128 limits, nanoseconds and test-only
record 10006 with typed array, BigInteger and calendar properties. The temporal
generators use UTC. To regenerate with a CE classpath from this directory,
run the following with a temporary class directory.

```sh
classes=$(mktemp -d)
javac -proc:none -cp "$cp" -d "$classes" FutureFixtures.java TypeFixtures.java UniformFixtures.java
for name in FutureFixtures TypeFixtures UniformFixtures; do
  java -cp "$classes:$cp" "grpc.client.interop.$name" | cmp - "$name.hex"
done
java -cp "$classes:$cp" grpc.client.interop.FutureFixtures $(node future.js)
java -cp "$classes:$cp" grpc.client.interop.UniformFixtures $(node uniform.js)
```

The [live type checks](types-live-tests.js) cover all eight arrays and
BigInteger keys, operands and values on both stores. Exact calendar and zone
checks run on POF storage. See the [Java storage limits](../../POF.md#calendar-values).

The [Java key identity fixtures from Python #386](https://github.com/oracle/coherence-py-client/tree/883be59855bd660fa1ddfd07e61530faf0c340df/tests/fixtures/pof)
are copied unchanged. The conformance runner regenerates `KeyIdentityFixtures.hex`
(SHA-256 `015784ca6c36a8c14d99c155240dd6a758c7460c83ae6c073dcdad87826df6e2`)
and compares all nine rows. The [live test](key-identity-live-tests.js) uses
two sessions with different Long bindings on the same POF cache. A primitive
reader must reject the boxed 1 in paged, filtered and streaming queries and
then read the shared 42 on the same handle. Java storage can normalize a key
during conversion, so this byte-preservation check uses POF storage.

The [shared Python fixtures](https://github.com/oracle/coherence-py-client/tree/e6913df9e08d97d747658b97d7145fb405fc33ab/tests/fixtures/pof)
supply `EvolutionFixtures.java`, `BetweenFixtures.java` and `BetweenFixtures.hex`.
The conformance runner passes the five JS-edited v3 Accounts from
[evolution.js](evolution.js) to Java. It checks the data version, the v1
reader's balance edit from 42L to 43L, and the exact remaining fields,
including a nested unregistered type, a character and decimal array, and
an explicit null. Java also regenerates the range filters and checks their
endpoints. The expected stdout SHA-256 is
`03491fa8297185ef6d7e82e9dc0580a99ed07f9422d5e22a7496d7829fec38aa`.
The [live range tests](between-live-tests.js) cover both JS builders and both
storage formats, including adjacent Long values above the safe integer range
for POF.

The 44 controls come from
[ControlFixtures.java](https://github.com/oracle/coherence-py-client/blob/2dc41ab99833741b9174dd57ac2a9cad3805422d/tests/fixtures/pof/ControlFixtures.java).
Run `java -cp "$cp" ControlFixtures.java` with the CE classpath. The SHA-256 of
stdout is `5c47e24004e43becf5e939018888e98d4de5cf07ca5077c0f5da436244115be9`.
The live tests in `width-live-tests.js` check seven equal-valued keys, filter
operands, encoded near hits, collections and int arrays on both storage formats
across all five release lines.

[ComparatorFixtures.java](ComparatorFixtures.java) adds nine natural, delegated and chained
orders to the five comparators in ControlFixtures. Run `java -cp "$cp" ComparatorFixtures.java`
with a CE classpath and compare stdout to [ComparatorFixtures.hex](ComparatorFixtures.hex)
(SHA-256 `b00aa56fcce63b75860096316f7f9f6f4e5d8ef03887ddc7a6defc3d0b304bb5`). The
live comparator tests exercise JSON and POF on both storage formats. The matrix checks
the proxy JAR for the v0 SortedResultHelper from [Java #228](https://github.com/oracle/coherence/issues/228)
before testing signed and large integers, null ordering and Account properties.

[Query stream tests](query-stream-live-tests.js) check repeated and null values,
early exit, cancellation and reuse of the same cache on all five lines. On
proxies with the sorting fix they also check both directions of a filtered
query with identical values under different keys.

## Supplemental Java controls

The offline tests compare request fields and ordered results against the exact
[Java fixtures shared with Python and Go](https://github.com/oracle/coherence-py-client/tree/22cb3099ddfb419274f14eaa0e8188048c7885dd/tests/fixtures/pof).
The SHA-256 check covers each complete fixture including line endings. To reproduce
the 18 query cases, compile `QueryFixtures.java` from that pin with the CE classpath
and run `grpc.client.interop.QueryFixtures`. Compare stdout with `QueryFixtures.hex`.
The live query tests run with `interop.py --live` on both stores. They exercise the
same five CE release lines below, with snapshot build 68 for the new controls.

| Java control | Indexed POF fields |
| --- | --- |
| ContainsAll 65, ContainsAny 66, Contains 67 | Extractor at 0, collection or single boxed value at 1. Arrays share these filters. |
| Like 77, Regex 201 | Extractor at 0, pattern at 1. Like writes ignore-case at 2 when true and the escape at 3 when nonzero. |
| MultiExtractor 54 | Object array of extractors at 0. The projection is an ordered collection. |

The seven [AssociationFixtures](AssociationFixtures.java) controls and their
[configuration](association-pof-config.xml) come from
[Python #406](https://github.com/oracle/coherence-py-client/tree/804d12d7c35f865241c0ef72d15075650c1c7a7d/tests/fixtures/pof).
The fixture runner supplies the generator's original classpath resource and
registers types 10007 and 10008 only in the temporary S2 configuration.
[AssociationPeer](AssociationPeer.java) selects collocated and outside keys
using the service partitioner, then checks actual placement in the target and
natural partitions with independent partition filters. The [JS driver](association-live.js)
checks missing and present anchors, equal values under distinct keys, callbacks,
ordinary and bulk requests, removal and Java reads. Scalar anchors run on both
stores. The two portable Java key classes use POF storage only.

The same [fixture pin](https://github.com/oracle/coherence-py-client/tree/22cb3099ddfb419274f14eaa0e8188048c7885dd/tests/fixtures/pof)
supplies `AggregationFixtures.java` and the 22 cases in `AggregationFixtures.hex`.
They cover 16 requests including QueryRecorder and six result frames.

| Aggregator | Java wire layout |
| --- | --- |
| Average 20, Sum 23, Distinct 29, Reducer 250, Max 24, Min 25 | Explicit false parallel flag at 0, extractor at 1. Max and Min include a null comparator at 2. |
| QueryRecorder 251 | Boxed Integer at 0, EXPLAIN (0) or TRACE (1). |
| QueryRecord 260, partial 261, step 262, lookup 263 | Mode and partials. Each partial has a PartitionSet (171) and recursive steps with lookup metadata. |
| Top 252 | Parallel flag, extractor, natural or property comparator and positive count. |
| Composite 26, Group 34 | Object array of aggregators, or group extractor, aggregator and optional having predicate. |
| Priority 39 | Schedule at 0, nonzero execution and request timeouts at 1 and 2, nested aggregator at 10. |

The 21 cases in `ProcessorFixtures.hex` use the same Python pin. Run the shared
`grpc.client.interop.ProcessorFixtures` generator from the Python project root so
it can load `tests/fixtures/pof/processor-pof-config.xml`. The JS fixture keeps
only the [Item class](ProcessorFixtures.java) for live version checks on POF
storage. The other processor scenarios run on both POF and Java storage.

`conditional-put-live-tests.js` checks `0`, `false` and the empty string with
both return modes, matched and rejected conditions, insertion into an absent
entry, explicit null and positive controls, and bulk invocation. A separate
generated v0 Get client checks the presence flag and exact JSON value bytes
after each operation. The existing S2 matrix runs these checks on v0/v1,
JSON/POF and both stores. The fixture and serialization policies are unchanged.

| Processor | Java wire layout |
| --- | --- |
| Null 16, Preload 98, Touch 105 | Empty body. |
| Composite 90, Conditional 91 | Processor array at 0, or filter at 0 and nested processor at 1. |
| ConditionalPut 92, ConditionalPutAll 93, ConditionalRemove 94 | Filter at 0. Put writes value at 1 and true return flag at 2. PutAll writes a map at 1. Remove writes a boxed Boolean at 1 even when false. |
| Increment 96, Multiply 97 | Manipulator or null at 0, typed operand at 1, optional post flag at 2. |
| Updater 100 | UniversalUpdater 193 or CompositeUpdater 51 at 0, operand at 1. Numeric processors also accept PropertyManipulator 99. |
| VersionedPut 101, VersionedPutAll 102 | Registered Versionable or map at 0, optional insert and return flags at 1 and 2. |

`NestedNumericFixtures.java` supplies nine additional JSON/POF pairs in
`NestedNumericFixtures.tsv` (SHA-256
`31b1bc1774205b0992f7f7e700e5c9780bd11820298f95bcc270fb49abf7bf14`).
It independently deserializes and executes every control against a Java entry.
Nested arithmetic reads through the full chain and updates through a parent
extractor plus a leaf updater. The controls cover both return modes, deeper
paths, explicit literal dotted keys, flat properties and whole-value arithmetic.
The original shared processor controls remain unchanged. The S2 runner
regenerates these pairs and checks live state with a separate v0 Get client on
both protocols, serializers and storage formats.

`EmptyProcessorMapFixtures.java` supplies ten JSON/POF pairs in
`EmptyProcessorMapFixtures.tsv` (SHA-256
`4f07fc53989bb4e4ac1c4a748db8413929a97f719fb4c314bec73d5855608641`).
It deserializes empty ConditionalPutAll and VersionedPutAll controls, including
all versioned flags and composite/priority wrappers, and executes them against
entries that reject any write. JS preserves the inner JSON `entries: []` and
the empty POF map without requiring a Versionable registration for zero rows.
The live checks select existing, null and absent mappings, verify raw state
through an independent v0 client, and require later composite steps to execute.
An explicit empty outer selector remains a separate local no-op. The existing
shared fixtures and client implementation are unchanged.

`versioned-values-live-tests.js` rejects missing and null versioned proposals
before readiness, RPC submission or near-reader invalidation, including a bad
later composite step and a mixed valid/invalid embedded map. It uses the existing
S2 harness and empty-map controls without changing Java fixtures. JSON positive
controls use stock `JsonObject` `@version` values on both stores to check insert,
stale-version and matching-version behavior. An independent v0 observer verifies
presence and exact JSON value frames. Ordinary conditional nulls, empty embedded
maps and same-session reuse remain valid; POF keeps its existing registration checks.

`required-extractor-live-tests.js` checks extraction processors and index requests
before readiness, transport dispatch or near-reader invalidation. It covers missing
children, invalid extractor kinds and nested comparator definitions on both protocols,
serializers and stores. Positive identity, key, chained and multi extraction and
conditional index controls reuse the unchanged Java path fixtures. Independent v0
reads verify stored values, mapped null and same-session reuse. Custom JSON controls,
optional comparators and nonempty literal property names remain supported.

`composite-result-live-tests.js` checks nested, conditional and priority composite
results, nullable leaves, omitted bulk rows, independent stored-value observations
and same-session reuse on both protocols, serializers and stores. Scripted tests
reject malformed result structures before application decoding and retain mutation
fences through the terminal reply. Existing Java path fixtures and S2 pins are unchanged.

### Path fixtures

[PathFixtures.java](PathFixtures.java) generates 31 supplemental controls with
`ExternalizableHelper.toBinary` and checks Java decoding and byte-for-byte
re-encoding. With the CE classpath in `cp`, run from the repository root

```sh
out=$(mktemp -d)
javac -proc:none -cp "$cp" -d "$out" test/pof/PathFixtures.java
java -cp "$out:$cp" grpc.client.interop.PathFixtures > "$out/PathFixtures.hex"
cmp test/pof/PathFixtures.hex "$out/PathFixtures.hex"
```

All five lines through 27.01 build 69 produced SHA-256
`d37ce5bfa4bd81815dfcf21ca850b33d8d6a5d35e8abcabd1f49aabcce590b09`.
The offline tests compare request fields and nested controls against these
frames. The live tests exercise key extraction with both JSON and POF clients
and both storage formats. On POF storage they check composite key ID 2^53+1,
typed compact values, missing fields, explicit null, index maintenance and
nested updates. The Java peer independently checks the Long-keyed Account
after the JS binary update from 42 to 43. The JS framed read also checks
the version and untouched owner and currency. Java storage rejects binary
paths on single invokes and retains the original Account.

### Vector fixtures

[VectorFixtures.java](https://github.com/oracle/coherence-py-client/blob/745790e35cf7c0006464419aa7be488d26b08fad/tests/fixtures/pof/VectorFixtures.java)
generates the [22 checked frames](VectorFixtures.hex). Compile with `javac -proc:none`
on the CE classpath and run `grpc.client.interop.VectorFixtures`. Its stdout
has SHA-256 `dfa95c1005fe58f8231c5270a18ce2eb7ec19a5fd7d9d8dafd49005165baea5b`
on 15.1.1-0-6, 26.1.0-0-0, 26.10 and 27.01-SNAPSHOT build 68.

| Type | Java wire layout |
| --- | --- |
| BitVector 930, Int8Vector 932, Float32Vector 935 | Field 0 uses uniform octets. Bit and float counts measure big-endian words of eight and four bytes respectively. Int8 counts bytes. |
| DocumentChunk 951 | Optional float vector at 0, text at 1, string-keyed metadata at 2. |
| BinaryQuantIndex 937 | Extractor at 0, oversampling factor at 1. |
| SimilaritySearch 925 | Extractor, vector, distance (927 cosine, 928 inner product, 929 squared L2), maximum results, filter and brute-force flag at fields 0–5. |
| SimpleQueryResult 936 | Key at 0, distance at 1, value at 2. Zero distance may be omitted and small whole scores can be compact. |

Both the CI matrix and `interop.py --live` run the [v0 and v1 search tests](vector-live-tests.js)
on both stores for the four supported lines. CE 14.1.2 has no vector registrations.
The two-document index test checks installation, lookup and removal. It does
not measure approximate search recall. See the [version limits](../../POF.md#vector-search).

## Supplemental Extend controls and record references

The [Go 57ad1002 generators](https://github.com/oracle/coherence-go-client/tree/57ad1002de489110d78becf5f44d5a40aa32a410/test/pof)
supply ExtendFixtures and ReferenceFixtures. The split harness regenerates
the 11 control frames and four reference cases and compares the outputs
byte for byte. The reference generator uses its own reference-enabled
SimplePofContext. It checks aliasing, cycles and distinct equal records.
The server fixture settings remain unchanged. The FutureFixtures and
UniformFixtures Java readbacks verify the same 55 edits produced by the
local property, typed and opaque paths. Run the offline tests with
`npm exec mocha test/extend-tests.js test/pof-edit-tests.js`.

## Ordered indexes

The [live index tests](index-live-tests.js) exercise JSON and POF maps and
caches against both storage formats on all five gRPC lines. Each handle creates
an ordered index with natural order or `SafeComparator`, queries matching keys,
updates a value and removes the index. Each POF client compares both
[query plans](../../POF.md#query-plans) with a JSON observer on the same cache.
The [comparison](compare-plans.js) reads signed partition words losslessly
from the JSON response. It matches each partial by partition IDs and checks
disjoint coverage of all 257 partitions, nested filters, estimates, key counts,
extractors, index kinds and ordered flags. It ignores elapsed time and variable
index descriptions after the index kind.

`EXPLAIN` identifies the extractor, index and ordered flag. `TRACE` checks the
actual candidate count before and after the lookup. With the index, the range
filter reduces five keys to three, then four after the update. With no index,
the lookup leaves all five keys for the scan.

## Supported controls

The gRPC v0 checks cover CE 14.1.2-0-10, 15.1.1-0-6, 26.1.0-0-0, 26.10 and
27.01-SNAPSHOT (build 64 for the initial controls and build 69 for the new
path controls). Binary paths require POF storage. The other controls here
work on both POF and Java storage. Each type uses version 0.
The IDs come from [coherence-pof-config.xml](https://github.com/oracle/coherence/blob/a2163b9e3d960a980196788d77a8d71c0c643625/prj/coherence-core/src/main/resources/coherence-pof-config.xml).
The indexed fields follow the corresponding Java class's `writeExternal(PofWriter)`.

| Java controls and type IDs | Wire fields and checked operations |
| --- | --- |
| KeyExtractor 53 | Delegate extractor at 0, defaulting to IdentityExtractor. |
| PofExtractor 58, PofUpdater 59, SimplePofPath 140 | The path stores an int array at 0. The extractor writes target 0 (value) or 1 (key), path and optional Long type offset from T_UNKNOWN. The updater writes the path at 0. |
| IdentityExtractor 52, UniversalExtractor 192, ChainedExtractor 50 | Identity has no fields. Field 0 holds a property or no-argument method name, or an array of extractors for a chain. Tested with queries, index add/remove and extraction. |
| AlwaysFilter 61, NeverFilter 80, PresentFilter 84 | No fields. Count over filtered entries. |
| Equals 68, GreaterEquals 69, Greater 70, In 71, IsNotNull 73, IsNull 74, LessEquals 75, Less 76, NotEquals 81 | Extractor at 0 and boxed operand at 1, including explicit null or an In collection. Tested on keys, entries, values and filtered Count. |
| All 60, And 62, Any 63, Between 64, Or 83, Xor 86, Not 82 | Field 0 is an object array of filters, or a single predicate for Not. Tested with filtered queries and Count. |
| KeyAssociatedFilter 200 | Outermost query predicate at 0, boxed or portable anchor at 1. |
| InKeySetFilter 72 | Predicate at 0 and key collection at 1. Tested with string and portable keys. |
| ExtractorProcessor 95, Count 28 | Extractor at 0 for `invoke` and `invokeAll`. Count has no fields and supports cache, key and filter scopes. |
| SafeComparator 43, InverseComparator 42 | Optional delegate at 0. Safe writes the null-first flag at 1 when true. |
| ExtractorComparator 44, ChainedComparator 40 | Value extractor or ordered Object[] of comparators at 0. |
| MapEventFilter 79 | Mask at 0 and predicate at 1. Public subscriptions with 0x14 lite and 0x29 full, reconnects and cache recreation. |
| MapEventTransformerFilter 88 | Event filter at 0 and ExtractorEventTransformer 121 at 1. The transformer uses a boxed true at 0 and one value extractor at 1 for both old and new values. |

Unsupported builders, including parameterized extractors, custom comparators
and scripts, fail locally. POF controls cannot be used as
application values. The shared-subscription test combines all-entry lite invalidation,
two identical pairs of view filters and a full public listener on the same cache.
It checks the near-cache and view subscription patterns. Their local storage and
consistency policies are tracked separately in #199 and #200.

## Live portable peer check

Run a disposable gRPC v0 member using the S1 `pof-config-v2.xml` for both proxy and
POF storage. The fixture registers the Java record `CompositeKey` (10001) and
`AccountV2` (10002). Use a fresh `pof-*` cache and the default scope.

1. From Java, put Ada, 42L, EUR under the key ("west", 9007199254740993L).
   Compare the serializer's framed key with S1 `composite-key`. Independently check
   the service partition against the framed key's natural partition. Strip any
   storage integer decoration before comparing internal bytes.
2. Run `COHERENCE_SERVER_ADDRESS="$HOST:$PORT" node test/pof/portable-live.js "$CACHE"`.
   It reads the entry as v1, edits the balance and performs single and bulk checks.
3. When Java sees `"update"` mapped to `"ready"`, verify Ada, 43L, EUR at the original
   key and Bob, 7L, GBP at the next ID. The cache must contain three entries.
   Within ten seconds update Ada's balance to 44L in Java. The JS peer checks the
   listener key and both values, then removes the listener with a new key instance.

## Continuous aggregation

[Scripted transport tests](../continuous-aggregation-tests.js) check the
Java `ControlFixtures` and `AggregationFixtures` frames inside CacheService
operation 29, including a POF cache opened on a JSON session. They exercise
negotiation, cancellation, stream isolation and terminal response validation.

The [split-member checks](continuous-aggregation-live-tests.js) run JSON
and POF against both storage formats. On the homogeneous Java fixture,
`interop.py` checks the gRPC libraries for `ContinuousAggregationRequest`
to set the expected outcome independently of the client. CE 14.1.2-0-10
and 15.1.1-0-6 selected protocol 1. CE 26.1.0-0-0, 26.10 and 27.01 build 78
supported all six operations. Checks include predicate entry and exit,
empty results, shared registration through a second session, explicit
removal and continued v0 access. The production client negotiates the
protocol on each call. A supporting proxy can still reject registration
if a storage owner lacks support.

## CacheService protocol 1

[CacheService interop](cache-v1-live-tests.js) uses an opt-in v1 session and
a v0 peer on the same S2 split-member fixture. It exercises JSON and POF
against both storage formats on every CE line. Tests include the S1 Account
frame, typed and encoded bulk access, filters, paging, processors, indexes,
aggregation, near reads, view recovery and destroy followed by recreation.
[Event metadata](event-metadata-live-tests.js) and [listener projections](projection-live-tests.js)
run with each protocol. The v1 expiry flag is checked separately from synthetic
and priming flags. [Scripted tests](../cache-v1-tests.js) use a local grpc-js
service to inject invalid replies, cancellations, expiry and stream loss.

[Bulk key regressions](bulk-key-live-tests.js) check Binary, byte array and string
pairs in both insertion orders through typed and encoded writes. An independent
v0 reader checks exact key frames and values; the writer also checks direct,
filtered and bulk reads. [Java #255](https://github.com/oracle/coherence/issues/255)
affects converting multi-entry writes to Java storage. The ordinary matrix
excludes the v1 Java-storage bulk case and mixed-key repair seed only for the
three reproduced `ConverterMap.class` hashes in `interop.py`. Unknown classes
run all cases. To qualify a fixed server with no exclusions:

```bash
python3 test/pof/interop.py "$TCK/fixtures" "$work/cp.txt" --binary-put-all-only
```

These exclusions affect tests only. Client dispatch and shared fixtures are unchanged.

## Live gRPC v0 checks

Use a disposable CE conversion fixture with a plaintext proxy on its own port, default scope,
and the `grpc/client/interop/conversion` cache and POF configs. The `pof-*` service uses
`ConfigurablePofContext` and `java-*` uses `DefaultSerializer`. Register the fixture's
`grpc.client.interop.conversion.Account` (ID 10002, version 2) in the fixture JVMs, including
its test-only Java serialization allowlist entry. Leave production policy unchanged.
The [JS binding](account.js) uses String, Long and String at indexes 0, 1 and 2.

```sh
export COHERENCE_SERVER_ADDRESS="$HOST:$PORT"
export S1_MANIFEST
node_modules/.bin/mocha test/pof/live-tests.js test/pof/control-live-tests.js test/pof/query-live-tests.js test/pof/aggregation-live-tests.js test/pof/event-control-live-tests.js test/pof/event-metadata-live-tests.js test/map-listener-pof-tests.js test/pof/view-live-tests.js test/pof/near-live-tests.js --exit
```

The live suite allocates random cache names. It exercises both storage services, including
independent sessions, numerically distinct keys, decoding failures, lifecycle and a key listener.
The event control checks read the eight [S3 transitions](https://github.com/oracle/coherence/issues/218)
from the pinned manifest and use a second JS session for writes. They check routing
to each public listener, keys, full old/new values and a standalone lite-only
subscription. They also interrupt the stream, deliberately miss writes, refresh
from a filtered snapshot after each of three reconnects, then recreate the cache.
The [event metadata tests](event-metadata-live-tests.js) exercise JSON and POF clients
against both stores. They check single-key priming and ordinary updates across
reconnects, opt-in per-owner gRPC refreshes with exact ordinary old/new values,
active-only restoration, TTL and explicit deletion on lite and shared full subscriptions, and
near-cache invalidation. The v0 protocol reports synthetic and priming flags
independently and leaves expiry unknown.
The [listener lifecycle tests](../listener-lifecycle-tests.js) check exact UID and filter ID handling.

[ProjectionFixtures.java](ProjectionFixtures.java) regenerates the Java `length()`
selector shared with [Python #429](https://github.com/oracle/coherence-py-client/pull/429)
and [Go #222](https://github.com/oracle/coherence-go-client/issues/222).
The [request tests](../pof-controls-tests.js) compare exact POF bytes and JSON
controls accounting for short aliases and the default value target.
The [projection tests](projection-live-tests.js) run alongside the metadata tests
on both storage services. They check the ordinary filter and key listeners,
near invalidation, projected old and new lengths, reconnect and removal.

The [near cache scenarios](../near/live.js) hold actual unary responses and
bulk completion while a second session changes the data. They check remote
request counts, server expiry and independent listener cleanup. A second
scenario interrupts the v0 stream and holds the replacement subscription
acknowledgement to verify that reads bypass the front until recovery.
The suite also checks all eight S3 transitions with same-key markers, reads
from a public listener, clear, truncate with immediate insertion, sibling
formats and a held write callback across destroy and same-name recreation.

The [encoded near checks](encoded-live-tests.js) run in CI and locally with
`--live`. They read an unknown POF type on matching storage and use a Java
Account when conversion is required. They also check framed null, remote
invalidation, full callbacks without local bindings, reconnect, truncate and
server-side `hasEntry` comparisons for JSON and POF on both storage services.

The [view checks](view-live-tests.js) run with JSON and POF sessions on both services.
They hold each subscription acknowledgement until a second writer delivers an event, then
change entries during the initial query and a repair. They compare the complete result with
a fresh filtered query. The same suite exercises the eight S3 transitions with same-key
markers, expiry and present null, false and zero.

The [predicate cases](view-predicates-live-tests.js) mirror
[Python #390](https://github.com/oracle/coherence-py-client/blob/694614da7ed73de8de303fce36fed99c0520fdf0/tests/view_predicates.py).
They compare each view with an independent filtered query and explicit expected
rows through updates, removal, expiry, a missed insert during a listener gap
and a delete after recovery. The [offline tests](../view-predicate-tests.js)
check the same captured predicate across subscriptions and queries using the
existing QueryFixtures and PathFixtures, including after caller mutation.

The [typed repair tests](view-repairs-live-tests.js) extend
[Python #391](https://github.com/oracle/coherence-py-client/blob/9a1030da180c4d846e76b9d83a62134a05e780e9/tests/repair_queries.py)
with JS Integer zero, both signed Float zeros, Double NaN and byte array keys.
They inspect each v0 and v1 entry query and all rows before local filtering, including two
mixed batches and individual updates, exits, reentries and deletes. The
registered S2 Account works with both stores. The S1 CompositeKey requires
POF storage. [Offline tests](../view-repairs-tests.js) cover failures, key
widths, frame ownership and the JSON fallback before chunking.

The [keys-only cases](key-view-live-tests.js) reuse the shared score transitions,
verify the two lite masks and compare membership against an independent key query.
They disallow entry queries while testing repairs, interrupted streams, expiry,
stored null and an unregistered POF value. A separate check closes one key view
while an entry view continues to receive departures.

The [local projection cases](projected-view-live-tests.js) compare all eight
score transitions with separately queried source values. They check that a
matching null projection survives, a missed write is projected on reload and
expiry removes the key. They also project a large Account within a small
resident budget, exercise separate Integer and Long keys in POF, and check
sibling membership after the projected view closes.

The [local change checks](view-changes-live-tests.js) subscribe to value,
keys-only and projected views with a second writer. They compare old and new
values, unchanged results, present null, predicate exits, expiry, overflow
and replay after a held disconnect. Each check verifies that the local
subscriptions leave the existing server routes in place.

The [projection index cases](view-index-live-tests.js) compare each local
bucket with a detached view scan and an independent filtered server query.
They cover duplicate projections, POF Integer and Long, null, independent
overflow, updates, predicate exit, removal, explicit rebuild after a held
disconnect and expiry. The tests reject server index operations.

The [recovery scenarios](../view/recovery.js) compare the live image to fresh server
queries after writes settle. They interrupt the reader's real event stream three times,
hold reconnect until writes complete, and require a new snapshot before reads resume.
They also check truncate, sharing equivalent subscriptions with ordinary listeners,
remote destroy, recreation and session close. Session close runs independently of
concurrent remote destroy because that overlap can stall older v0 servers
([Java #230](https://github.com/oracle/coherence/issues/230)).

The [offline cases](../view-recovery-tests.js) cover interruption of a later query
chunk, generation retirement during reload, bounded retries, overload, capacity,
periodic synchronization and cleanup. The [public API tests](../view-api-tests.js)
check local reads, metrics, detached values and iteration across resets. See the
[examples and write churn comparison](../view/README.md) for standalone usage.

Matching event bytes alone cannot establish binary pass-through. See the
[split-member observations](https://github.com/oracle/coherence/issues/217#issuecomment-8102823642)
and [Java #227](https://github.com/oracle/coherence/issues/227). The client decodes both an empty
event field and an explicit POF null (`1564`) as `null`.

## Measuring binary pass-through

Use the [S1 and S2 fixture checkout](https://github.com/oracle/coherence/tree/a2163b9e3d960a980196788d77a8d71c0c643625/prj/test/functional/grpc-client-tck).
With JDK 21, Maven, Python 3.10+ and Node on PATH, set `TCK` to the absolute path of that
`grpc-client-tck` directory. From the compiled client root run

```sh
work=$(mktemp -d)
mvn -nsu -f "$TCK/fixtures/live/classpath.xml" -Dce.version=26.10 \
  dependency:build-classpath -Dmdep.outputFile="$work/cp.txt"
python3 test/pof/interop.py "$TCK/fixtures" "$work/cp.txt" --live > "$work/results.jsonl"
```

Use `--live` to run the interoperability suite on the same split members after all
counter checks. Test output goes to stderr. Omit it for the standalone measurements.
For a different release change `ce.version` and use a new classpath file.

The [runner](interop.py) adds the S1 CompositeKey to a temporary S2 mapping. With
`--live` it also registers the Versionable Item (10005) for the processor tests. It runs one
storage member and one storage-disabled proxy on loopback, using the default scope.
The [Java peer](KeyPeer.java) compares the natural partition and undecorated key for
Integer 1, Long 1, Boolean true and CompositeKey. Java seeds all four keys, JS reads and
updates them, and Java checks and removes each mapping. Negative cases cover a missing
registration (10003) and the wrong type for Account.balance. POF storage can retain these
opaque frames. Typed decoding fails. Converting to Java storage rejects the overwrite
and preserves the previous Account. These checks run outside the counter measurements.

The shared [S2 harness](https://github.com/oracle/coherence/issues/217) resets both JVMs
before each operation and samples them after the v0 response or stream completes.
It inspects the undecorated value in storage, independently of the client's captured
request and response fields. Each run emits 25 JSON lines for typed and encoded POF
against both services and JSON against POF. The JSON control uses the fixture's
`account` alias. The encoded driver has no registered Account class.

On CE 14.1.2-0-10, 15.1.1-0-6, 26.1.0-0-0, 26.10 and 27.01-SNAPSHOT build 64,
typed and encoded POF on POF storage preserved the logical Account bytes with zero
application codec calls on both members. This covers insert input, overwrite input
and previous output, get output, two-entry putAll input and getAll output. The first
put returned an empty previous field for both services. JSON to POF and POF to Java
triggered the expected proxy conversions in both directions. These measurements
exclude key routing, triggers, indexes, processor envelopes, queries and events.

## Shared conversion driver

For each service, use **one new cache** for the whole sequence. Run the five commands
in order, from the client root or by absolute path. Each invocation creates a new client session.
The server harness can sample and reset its counters between invocations.
The executable driver also runs directly with the Java [S2 fixture](https://github.com/oracle/coherence/issues/217#issuecomment-8088339056).
With Node on `PATH`, pass `--driver js:v0:/absolute/path/to/test/pof/live.js` to its `run.py`.

```sh
set -e
for storage in pof java; do
  cache="$storage-js-$(node -p 'crypto.randomUUID()')"
  for op in put overwrite get putall getall; do
    node test/pof/live.js "$HOST" "$PORT" "$cache" "$op"
  done
done
```

The driver uses the regular JS `Session` and v0 `NamedCacheService`. It asserts an absent
previous value, a previous balance of 42, a new balance of 43 and final balances of 42 and 43
for keys `a` and `b`. Each JSON line records the actual gRPC request and response fields in
hex. The hex includes one external framing byte. A zero-length previous value means no mapping.
Compare the final entries with a Java reader after sampling the counters. Only server-side
measurements establish which operations avoided conversion.

## Opaque future-field controls

`OpaqueFixtures.java` and `OpaqueFixtures.hex` are unchanged from
[Go #267 at 904d545](https://github.com/oracle/coherence-go-client/tree/904d545bea1d9a7651e51eef6c576fa0fa1913b9/test/pof).
The Java source SHA-256 is `1bb51d5baa42bd9dcd5fba00b77437f7e388229e806e562dc98224558b6a9045`;
the ten-frame file is `06dec579758fb9216fdc7f444a4a34e6b6c2b8850a042716cbd16b85affe52f9`.

The conformance runner regenerates these frames and independently checks ten
local field edits with Java. `OpaqueEvolution.java` uses the same Holder and Item
classes at data version 1 to check ten additional typed edits. This keeps JS's
existing rule that a flat binding retains unknown properties only from a newer
version. No shared fixture bytes or schema acceptance rules change.

The unit tests cover truncated and malformed payloads, duplicate uniform map
keys, owned raw bits, graph and typed API boundaries, sparse holes and combined
read/write limits. The live suite forwards all ten records and their typed edits
through v0 and v1 on POF storage, with an independent v0 encoded observer. The
application classes are intentionally absent from the shared server registry;
these are POF-storage checks, not a Java-storage registration or allowlist change.


## Explicit numeric aggregation controls

`NumericFixtures.java` and `NumericFixtures.hex` are copied unchanged from
[Go #266 at b0f002e3](https://github.com/oracle/coherence-go-client/tree/b0f002e3ad18605ee3bfbde484fb83564d7e97a9/test/pof).
The source SHA-256 is `d7d256839f4a3330eb0ce2e2484d896ae2aef803d88d7cd44eb04356638fff8a`;
the 12-frame file is `908c6557b1fda6002f5b01e6585b15ffd1c933b92261410176d7be8308254c0a`.
The common runner regenerates the Java controls and independent result frames
on every CE line. The live suite covers v0/v1 and both storage formats, with
comparator extrema and explicit primitive aggregators on JSON and POF.
The test harness reads the core alias resource and requires all fourteen
registrations together for the seven [Java #264](https://github.com/oracle/coherence/issues/264)
controls. With the aliases present, independent POF sessions seed and verify
the Java inputs for both serializers. With them absent, the suite checks
server errors for JSON requests and verifies same-session reuse.

The qualified CE 14.1.2 and 15.1.1 `DoubleMin` class with SHA-256
`e1bac5963b734866c8c6b563f857900f1e222dbd50b6d8f8d915edf00f3f660d`
starts at the largest finite double. For a single positive infinity the
suite expects that finite result only on this class. Other implementations
must return positive infinity. These checks run entirely in the test harness.

Controls include nullable results, 64-bit precision and overflow, floating
conversion, empty/all-null inputs, key and filter selections, priority,
composite and grouped results, and chained value comparators. Scripted replies
verify wrong numeric widths and malformed nested results fail before application
readers. Existing decimal aggregation, value wrappers and maintained-aggregate
eligibility stay unchanged.

The negative-only, zero-only and grouped `DoubleMax` controls also record a
historical server defect. The exact Java class SHA-256
`9f661802f44e00a690eeca49901399f2244e3ee7e21a38834408d423935a1d50`
(tested CE 14.1.2-0-10 and 15.1.1-0-6) initializes with positive
`Double.MIN_VALUE`. Only that class is expected to return the incorrect positive
minimum. All other classes must return the correct negative or zero result.
The runner logs the class digest and each observation; no case is skipped and
the client has no arithmetic correction or release-based inference. Independent
local Java aggregation and bytecode inspection confirmed both initializations.

## Aggregate result values

`AggregateResultFixtures.java` and `AggregateResultFixtures.tsv` are copied
unchanged from [Go at 5aebbae2](https://github.com/oracle/coherence-go-client/tree/5aebbae21cedd889f9e2bb74b5f130e5b41d1764/test/pof).
The TSV is Go's `coherence/testdata/aggregate-results.tsv`, SHA-256
`e8d37f9644112fc6a55d982fcfa73506cc227c39e997c1af1f21b9bf989c1875`.
Its seven rows contain Java-produced JSON and POF pairs for decimal sums,
groups and composite results, adjacent wide integers, omitted null fields
and tagged BigIntegers. The common runner regenerates the complete pair set
on every CE line without changing the shared S1/S2/S3 pin.

`aggregate-values-live-tests.js` checks both protocols, client formats and
storage formats. A POF writer establishes exact Long values; the JSON reader
must retain their aggregate values and group labels while its ordinary read
behavior stays unchanged. Nullable projections, nested composites/groups,
reducer key/value separation, decimal results, empty non-reducer results and
same-session reuse are checked. Empty JSON reducer serialization remains the
separate Java #259 publication gate; no client fallback is used.
