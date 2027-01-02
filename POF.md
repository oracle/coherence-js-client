# Native POF in the JavaScript client

Use Portable Object Format (POF) when the application shares Java type IDs and
indexed fields with Coherence, or needs to move already framed values. The Node
client supports [gRPC v0 and v1 for ordinary caches](README.md#choosing-the-cache-protocol).
It uses v1 for
[continuous aggregation](README.md#continuous-aggregation) and
[queues, deques and topics](README.md#pof-messaging).
Both use the same session registrations and need no JVM on the client.
JSON remains the default.

## Register a type and read it two ways

This example uses the [interop Account](test/pof/account.js). Its Java peer
registers type **10002**, version **2** and writes owner with `writeString(0, ...)`,
balance with `writeLong(1, ...)` and currency with `writeString(2, ...)`.
Run against a disposable service with this mapping on the proxy and storage members.

```js
const { Session, PofFrame, Filters, Processors } = require('@oracle/coherence')

class Account {
  constructor (owner, balance, currency) {
    this.owner = owner
    this.balance = balance
    this.currency = currency
  }
}

const accountType = {
  ctor: Account, typeId: 10002, version: 2,
  properties: [
    { index: 0, name: 'owner', type: 'String' },
    { index: 1, name: 'balance', type: 'Long' },
    { index: 2, name: 'currency', type: 'String' }
  ]
}

async function example (cacheName) {
  const session = new Session({ format: 'pof', pofTypes: [accountType] })
  try {
    const accounts = session.getCache(cacheName)
    await accounts.set('a', new Account('Ada', 42n, 'EUR'))
    const selected = Filters.greater('balance', 41n)
    const balances = await accounts.invokeAll(selected, Processors.extract('balance'))
    console.log(balances.get('a')) // 42n

    const frames = accounts.encoded()
    const ada = await frames.get('a')
    if (ada === null) throw new Error('Missing account')
    const copy = new PofFrame(ada.toBuffer())
    await frames.setAll(new Map([['b', copy]]))
    const previous = await frames.set('b', ada)
    console.log(previous?.toBuffer().toString('hex'))
    console.log((await accounts.get('b')).owner) // Ada
  } finally {
    await session.close()
  }
}
```

On matching POF storage the Account frame above is
`15929c0102004e0341646101422a024e0345555240`. A process that only copies framed
values needs bindings for portable keys, but can omit the Account binding. A
typed read, query result or listener payload needs the relevant value binding.

### Migrating a JSON application

1. Configure the proxy to accept `pof`. Register portable classes on every member
   that may need to deserialize them. A POF storage service also needs a matching
   POF context. A Java-serialized service needs a Java-serializable class. Keep the
   server's class, method and invocation restrictions in force. The test fixture's
   allowlist applies only to its disposable members.
2. Keep the JSON session default and supply `pofTypes`. Call
   `session.getCache(name, 'pof')` to opt in one handle at a time. JSON aliases such
   as the fixture's `account` map class names for JSON. POF requires numeric IDs
   and field layouts. A format override changes the wire serializer and leaves
   the service configuration and existing data in place.
3. Check keys, exact numeric widths, queries, previous values and both read
   directions with a Java peer before changing the session default. For a new
   key schema, plan a separate data migration. A cache name shared across formats
   still identifies the same server data in a given scope.
4. Handle errors explicitly. The client does not retry as JSON. A failure decoding
   a previous value can follow a successful write. Check the current mapping
   before deciding whether to retry.

## Values and keys

| JS input | Typed POF behavior |
| --- | --- |
| Integer-valued `number` in signed 32-bit range | Integer. Use `bigint` for larger integers. |
| `bigint` | Signed 64-bit Long. Out-of-range values reject. |
| `new pof.BigInteger(n)` | Signed 128-bit POF integer. Supply a `bigint` and read it back with `.value`. |
| `new pof.BigDecimal(12345600n, 4)` | Exact Java BigDecimal with value 1234.5600. Its coefficient, scale and POF width are available as `.unscaled`, `.scale` and `.bits`. |
| Fractional `number`, negative zero, infinities and NaN | Double. Use exact types in keys and comparison operands. |
| `new pof.Int16(n)`, `new pof.Octet(n)` | Java Short (−32768 to 32767) and a single byte (0 to 255). |
| `new pof.Float32(n)`, `new pof.Float64(n)` | Java Float (rounded once to binary32) and Double. Use `.value` to access the number. |
| `boolean`, `string`, `null` | Boolean, String and POF null. A typed `get` returns null for both missing and stored null. Use `has` or `getOrDefault` for presence. |
| `new pof.Character('€')` or `new pof.Char('€')` | Java Character. Supply one BMP character, including NUL. Surrogate code units are invalid here. Read it back with `.value`. |
| `Buffer`, other `Uint8Array` | Binary and byte array respectively. Their contents are application data. |
| `Int16Array`, `Int32Array`, `BigInt64Array` | Java `short[]`, `int[]`, `long[]`. |
| `Float32Array`, `Float64Array` | Java `float[]`, `double[]`. Each element keeps its IEEE 754 bits. |
| `new pof.BooleanArray([true, false])`, `new pof.CharArray('abc')` | Java `boolean[]`, `char[]`. The read-only `.value` is a Boolean array or a string of UTF-16 code units. |
| `pof.Date`, `pof.Time`, `pof.Timestamp` | Calendar day, wall time and date-time with nanosecond precision. See [calendar values](#calendar-values). |
| `pof.YearMonthInterval`, `pof.TimeInterval`, `pof.DayTimeInterval` | Raw intervals with signed components. See [intervals](#intervals). |
| `new pof.ObjectArray(['one', 2n, null])` | Java `Object[]`. Read the ordered elements from `.values`. Each element has its own wire type. |
| `new pof.SparseArray(13, [[3, 'a'], [12, 'b']])` | Sparse array with a logical `.length` and ordered index/value pairs in `.entries`. |
| `pof.UniformCollection`, `pof.UniformMap` | [Uniform containers](#uniform-containers) with a shared scalar declaration. |
| `Array`, `Map` | List and map with scalar keys. Collections may nest. Duplicate serialized map keys reject. |
| `new pof.Compact(value)` | Compact integer (−1 to 22), Boolean, empty string, empty collection, infinity or NaN. Compact constants have no boxed numeric width. |
| `FloatVector`, `ByteVector`, `BitVector`, `DocumentChunk` | Built-in [vector search](#vector-search) values. Use scalar or registered keys. |
| Registered object | Session-local binding with a stable ID of at least 1000, version, constructor and unique property indexes. |
| `PofFrame` | Only for `encoded()`. Constructor and `toBuffer()` copy the bytes. A miss returns JS null, a stored `1564` returns a frame. |

### Choosing a numeric width

POF distinguishes keys and filter operands by type. For example, these three entries
can coexist in one cache. A whole Double now reads back as `pof.Float64` so a later
write preserves its width. Fractional doubles, negative zero, NaN and infinities
read back as JS numbers. A negative-zero map key uses `pof.Float64` to prevent
JavaScript Map from normalizing it to positive zero.

```js
const { pof } = require('@oracle/coherence')
await scores.setAll(new Map([
  [1, 'Integer'],
  [1n, 'Long'],
  [new pof.Float64(1), 'Double']
]))
const rows = await scores.getAll([1, 1n, new pof.Float64(1)])
console.log(rows.get(new pof.Float64(1))) // Double
```

Use immutable scalar keys or registered key classes. Compact constants, lists,
maps, temporal values, intervals, arrays other than `byte[]`, Character, BigDecimal
and unbound records cannot be cache keys. A `pof.BigInteger` key is distinct from a Long, even for
`1n`. For ordinary application map values, keys may be null, Boolean,
string, Character, Binary or a boxed numeric type other than BigDecimal.
Decoded application maps follow JS Map identity rules for object keys.

Use a typed array for a Java primitive array. Ordinary arrays such as
`[true, false]` remain Lists. A `char[]` preserves each UTF-16 code unit,
including surrogate pairs and isolated halves. Ordinary strings require
well-formed Unicode. Check ranges before constructing typed arrays because
JavaScript can narrow their elements at construction.

### Exact decimals and tagged arrays

Construct a `pof.BigDecimal` from a `bigint` coefficient and an integer scale.
The default is the smallest width that preserves both exactly. The optional
third argument selects 32, 64 or 128 bits. The limits are 7 digits with scale
−95 to 96, 16 with scale −383 to 384, and 34 with scale −6143 to 6144.
Values outside those limits throw. Decoding preserves an explicit wider
representation, even for zero.

```js
const price = new pof.BigDecimal(1250n, 2)
const items = new pof.ObjectArray([new pof.Character('A'), price])
const row = new pof.SparseArray(10, [[2, items], [5, null]])
await cache.set('row', row)
const stored = await cache.get('row')
const amount = stored.entries[0][1].values[1]
console.log(amount.toDecimal().toFixed(amount.scale)) // 12.50
```

An `ObjectArray` must supply every element. Use `null` for a null element.
A `SparseArray` accepts strictly increasing, unique indexes in the range
`0 <= index < length`. In the example, index 5 is present with a null value
and index 6 is absent. The entire logical length counts toward the element limit.
Both wrappers copy and freeze their array structure. Mutable elements remain
shared until serialization. A bare JS array still writes a POF List.

Operation results keep their existing shapes. For example, an aggregate sum
returns a decimal.js value and a top-N result returns a JS array. Registered
fields inside a result use their declared types.

### Uniform containers

Use a uniform declaration when every element has the same scalar type. POF
writes that type once, even for an empty container. For example, an account
balance of `1n` is a Long. Passing `1` in its place fails at serialization
because JS maps it to Integer.

```js
const { pof } = require('@oracle/coherence')
const names = new pof.UniformCollection('String', ['Ada', 'Sam'])
const labels = new pof.ObjectArray(names.values, 'String')
const sparse = new pof.SparseArray(20, [[2, 10n], [17, 20n]], 'Long')
const balances = new pof.UniformMap('String', [['Ada', 1n], ['Sam', 42n]], 'Long')
const details = new pof.UniformMap('String', [['balance', 1n], ['note', null]])
await cache.set('balances', balances)
```

- Collections and sparse arrays take an `.elementType`. Map keys take a
  `.keyType` and values can have a separate `.valueType`. These declarations
  accept `Boolean`, `Char`, `Octet`, `Short`, `Integer`, `Long`, `BigInteger`,
  `Float`, `Double`, `String` or `Binary`. Use the JS representations in the
  table above, including `pof.Char` for Character and `Buffer` for Binary.
- For `ObjectArray`, declare only `String`, `Binary` or `BigInteger`.
  Java writes a uniform array of boxed primitives in the primitive array
  format. For example, a uniform Integer array reads back as `Int32Array`.
- A declared slot must be non-null. Omit the map value type for individually
  tagged values, including nulls and registered objects. For nullable elements,
  use an ordinary JS array or omit the element type on an object or sparse array.
- Read collections and object arrays through `.values`, maps and sparse arrays
  through `.entries`. Maps preserve pair order and reject duplicate keys.
  Sparse arrays count holes toward the element limit. These containers are
  values only and cannot be cache keys.

Matching POF storage retains the declarations. Java storage can deserialize
the container and write each element with its own tag. In that case you receive
an ordinary JS array or `Map`, or an `ObjectArray` or `SparseArray` without
an element type. Use matching POF storage when a portable property requires
a specific uniform header.

### Intervals

Use `new pof.YearMonthInterval(years, months)`, `new pof.TimeInterval(hours,
minutes, seconds, nanos)` or `new pof.DayTimeInterval(days, hours, minutes,
seconds, nanos)`. Nanoseconds default to zero. Only the first nonzero day/time
component may be negative. An exact leap second requires zero nanoseconds.
Year-month intervals preserve both signed integers. When years are zero,
months must be between −11 and 11. The live interval checks use POF storage.

### Calendar values

```js
const { pof } = require('@oracle/coherence')
const day = new pof.Date(2000, 2, 29)
const time = new pof.Time(3, 4, 5, 123456789, 'UTC')
const stamp = new pof.Timestamp(day, time)
await cache.set('when', stamp)
console.log((await cache.get('when')).time.nanos) // 123456789
```

Months start at 1. The last two `Time` arguments default to zero nanoseconds
and no zone. Use `'UTC'` or an explicit POF offset such as
`{ hours: -3, minutes: 30 }`. Hours are signed (−23 to 23), minutes unsigned
(0 to 59). A zero offset, UTC and no zone are distinct wire forms. For an
existing JavaScript `Date`, use `pof.Timestamp.fromDate(instant)` to choose UTC
at millisecond resolution. A bare JS `Date` has no implicit POF mapping.

**Use matching POF storage to preserve calendar fields.** Conversion through
Java storage can change the zone or require Java SQL types unavailable under
the service's deserialization policy. In the split-member fixture, reads of
`java.sql.Date`, `Time` and `Timestamp` failed after successful writes on
26.1.0-0-0, 26.10 and 27.01 build 74. The 14.1.2-0-10 and 15.1.1-0-6 controls
returned times and timestamps in the JVM's time zone.

### Indexed records and frames

Use `pof.encode` and `pof.decode` to work with data outside the session registry.
An unbound `pof.UserType` takes an application ID of at least 1000, a version and
strictly increasing index/value pairs. It records the specified wire fields
without applying property defaults. Send the result through `encoded()`. A
typed session still requires an application binding to read the record.

```js
const ada = new pof.UserType(10002, 2, [[0, 'Ada'], [1, 42n], [2, 'EUR']])
const frame = pof.encode(ada)
console.log(pof.decode(frame).fields) // indexed fields including the Long balance
await accounts.encoded().set('a', frame)
```

Portable properties support `String`, `Integer`, `Long`, `Boolean`, `BigInteger`,
`Char`, `BigDecimal`, `Object[]`, `SparseArray`, `UniformCollection`, `UniformMap`,
`Date`, `Time`, `Timestamp`,
`YearMonthInterval`, `TimeInterval`, `DayTimeInterval`, any of the eight primitive
array names above (including `byte[]`) or a registered nested type ID. For example,
`{ index: 4, name: 'amounts', type: 'long[]' }` takes a `BigInt64Array`.
Use a no-argument constructor with writable fields or a `create(fields)`
factory returning a fresh object. For append-only changes use `evolvable: true`.
Missing primitive numbers default to zero, booleans to false and reference fields to null.
For a scalar written using Java `writeObject`, set `boxed: true` on its property.
For example, `{ index: 1, name: 'id', type: 'Long', boxed: true }` preserves
the explicit Long type even for `0n` and `1n`. Boxed fields allow `null` and
default to `null` when absent. Use the default primitive binding for `writeLong`.
The two bindings can produce different keys for the same small number.

Reducer results validate each returned key against its original reply bytes before
returning the map. This also applies inside priority, composite and grouped results.
Java can materialize a portable key and re-serialize it with its own property writer
when building a reducer result. For example, a boxed Long property containing `1`
can become a compact primitive property. A boxed reader rejects that changed reply;
a reader matching the returned encoding cannot recover the original storage key.
Keep key schemas consistent, and use entry/key queries when the original stored
key representation is required. The client does not reconstruct missing identity.

Edit the same decoded instance to preserve the original data version and
appended fields. The reader validates those fields against the same wire limits
as the rest of the object, without calling their application factories.
A nested type used only in an unread suffix needs no registration. Copying
known properties into a new instance loses the suffix. See the
[immutable key and versioned bindings](test/pof/portable.js).
Unknown fields and version mismatches otherwise fail. Ordinary typed and
data-only codecs reject reference markers.

### Local property edits

A `PofFrame` exposes indexed application properties without looking up a
registration. Each path component traverses an application record. A missing
leaf returns `undefined`. An explicit null returns a frame. Missing parents,
array indexing and traversal through scalars fail.

```ts
const balance = accountFrame.property(1)
const edited = accountFrame.withProperty(pof.encode(43n), 1)
const cleared = edited.withProperty(pof.encode(null), 1)
const omitted = cleared.withProperty(undefined, 1)
```

Choose the encoding the Java schema expects, including width and compact
forms. Each edit returns an immutable frame and rechecks the complete wire
limits. Other bytes, including the enclosing type IDs, versions and unread
properties, remain unchanged. These are local edits. A subsequent cache set
replaces the entire value and can race another writer.

### Opaque future fields

`PofFrame` also validates and preserves uniform application-record and decimal
containers and the 16 raw bytes of Java `RawQuad`. These forms can remain in
unread future fields while an older registered reader changes a known property.
Their declared types, decimal widths and scales, sparse holes and raw bits stay
unchanged. Encoding the edited record rechecks the combined byte, element and
depth limits, including its known fields.

This is wire preservation, not a new typed value API. Reading these forms as
application values still fails, including an empty container with an unsupported
declaration. Cache-key eligibility and graph support are unchanged. References
inside ordinary records remain invalid. Flat evolvable bindings still require a
newer data version before retaining unknown suffix properties.

### Explicit record graphs

Use `pof.encodeGraph` and `pof.decodeGraph` only when the other endpoint
supports Java POF references. Construct each application record as a
`pof.GraphRecord`. Use ascending field indexes. Fields can point back to
the same record or share a child, including through a tagged container.

```ts
const root = new pof.GraphRecord(10020, 0, [[0, 'root']])
root.fields.push([1, root], [2, null])
const frame = pof.encodeGraph(root)
const copy = pof.decodeGraph(frame)
console.log(copy.fields[1][1] === copy) // true
```

Identities are scoped to one frame. Only application records have identities.
The codec does not consult a session registry or create application objects.
`PofFrame` can forward a validated graph through encoded value access. Local
property edits cannot transplant or invalidate identity tables. Decode,
change and re-encode the complete graph instead. This API does not enable
references on a server or change the set of supported keys.

### Inherited portable schemas

For classes using Java `PortableTypeSerializer`, mark **each** level with
`portable: true` in `pofTypes`. Register the base first and declare only the
fields introduced by that class. Indexes are local to a class, so both levels
below use index 0. Names must be unique across the hierarchy.

```js
const { Session, pof } = require('@oracle/coherence')
class Person { name = null }
class Employee extends Person { balance = 0n }
const session = new Session({
  format: 'pof',
  pofTypes: [
    { portable: true, typeId: 10110, version: 1, ctor: Person,
      properties: [{ index: 0, name: 'name', type: 'String' }] },
    { portable: true, typeId: 10101, version: 2, ctor: Employee,
      properties: [{ index: 0, name: 'balance', type: 'Long' }] }
  ]
})
const staff = session.getCache('staff')
const employee = await staff.get('a')
if (employee) {
  console.log(pof.dataVersion(employee), pof.dataVersion(employee, 10110))
  await staff.set('a', pof.withChanges(employee, { name: 'Grace', balance: 43n }))
}
```

Java stores one nested record for each type ID, in numeric order. Each level
evolves independently. Its writer uses the greater of the registered version
and the received version. Missing levels receive field defaults. The reader
retains unknown intermediate classes and unread trailing properties without
running their factories. The leaf constructor or `create` factory builds the
whole instance. `pof.dataVersion(value, typeId?)` reports the received version
for a level, defaulting to the leaf, and returns zero for a missing level or
a new instance.

Write a decoded instance back through its original session. Edit writable
fields directly or use `pof.withChanges` to make a shallow copy with the
retained data, including for frozen instances. Copying fields with object
spread loses the hidden data. Portable registrations are always evolvable.
Ordinary registrations keep their flat layout. Cross-version exchanges were
verified on POF storage. Conversion to another serializer requires matching
classes and registrations on the server.

### Wire limits

A frame contains exactly one `15` marker plus one complete POF root. Type ID 21 can
legitimately start that root with another `15`. Validation uses the [native wire
reader](src/pof.ts) with limits of 4 MiB, 100,000 elements and nesting depth 64.
It checks structure without confirming the target application's schema. Supported
wire nodes include sparse user types, lists, maps, primitive arrays,
Binary, tagged and uniform containers, characters, decimals, calendar values,
intervals and compact forms. Use the original frame for byte-exact forwarding.

Keep keys immutable. Full serialized key bytes determine bulk lookup and event
identity. The Java peer checked Integer 1, Long 1, Boolean true and the S1
CompositeKey (`west`, `9007199254740993n`). Equal keys built independently work
in `getAll` results. Use deterministic constructors and factories. Before
sending a registered key the client checks that decoding it preserves the
key's class, enumerable data and serialized bytes. Every received key must
reproduce its exact bytes, including keys in events and similarity results.
Ordinary application values remain readable across compatible bindings.
A mismatch raises `TypeError`. Bulk requests and key restrictions reject
duplicate POF wire keys. Near-cache reads coalesce repeated identities.

For gRPC, `setAll` and `encoded().setAll` capture entries in iteration order
before calling key factories. They encode and validate every key before
encoding any value. Editing the input map during serialization cannot
redirect a write or replace a later value. The client retains references
to the original values, so keep their contents stable during serialization.

For [associated queries](README.md#associated-key-queries), the anchor uses
the same boxed or registered POF type as a cache key. When a registered Java key
implements `KeyAssociation` or `PartitionAwareKey`, use its ordinary fields in
the JS binding. Java determines placement and supplies any internal decoration.
The [portable routing tests](test/pof/association-live.js) use POF storage.
Client-side routing methods and pre-decorated keys are unsupported.
A `PofFrame` cannot substitute for a typed key.

## Verified operations

All five tested CE versions had the same results below. Each row applies to
**14.1.2-0-10**, **15.1.1-0-6**, **26.1.0-0-0**, **26.10** and **27.01-SNAPSHOT
build 64** (core `27.01-20261226.160428-64`, proxy-common
`27.01-20261226.160701-64`). CE 14.1.1 has startup coverage only. Other server
builds and protocols are unverified here.

Each measured cell describes application **value** traffic. Both POF paths
use the same service, once with typed Accounts and once with framed values and
no Account binding. The JSON and Java columns are positive conversion controls.

| Client operation | Direction | POF wire, POF storage | POF wire, Java storage | JSON wire, POF storage |
| --- | --- | --- | --- | --- |
| `set` insert | One input, empty previous field | Pass-through | Conversion | Conversion |
| `set` overwrite | One input and one previous output | Pass-through | Conversion both ways | Conversion both ways |
| `get` | One output | Pass-through | Conversion | Conversion |
| `setAll` | Two inputs | Pass-through | Two conversions | Two conversions |
| `getAll` | Two outputs | Pass-through | Two conversions | Two conversions |

Pass-through means the client, stored and returned logical bytes matched wherever
present and **both** proxy and storage recorded zero application codec calls.
With Java storage the proxy read POF and wrote Java per input, and did the reverse
per output. With JSON wire and POF storage it wrote POF per input and read POF per
output. Storage counters stayed zero. The v0 initial put returned empty bytes on
both services. A previous-value field has no separate presence bit.

| Functional checks on POF and Java storage | Verified behavior | Pass-through |
| --- | --- | --- |
| `getOrDefault`, `has`, `hasEntry`, `hasValue` | Default on miss, presence and comparison | Unverified |
| `setIfAbsent`, `replace`, `replaceMapping`, `removeMapping`, `delete` | Previous values, successful and failed conditions | Unverified |
| Filtered `keys`, `entries`, `values`, index add/remove | Typed predicates and keys, natural ordering on Integer samples | Unverified |
| `invoke`, `invokeAll`, `aggregate` | Property, chained and identity extraction, Count. Results include empty String, zero and exact Long. | Unverified |
| Key, all-entry and filtered listeners | Full old/new, lite, matching subscriptions, reconnect and recreation | Separate measurements only |

No forwarding claim extends to keys, decorated storage records, indexes, triggers,
processor envelopes, query results or unmeasured operations. In particular, a
full v0 key event can carry exact bytes while the proxy converts them. See the
[measured listener behavior](https://github.com/oracle/coherence/issues/217#issuecomment-8102823642)
and [server optimization](https://github.com/oracle/coherence/issues/227).
A shared subscription can deliver full values to a lite listener.

### Encoded near caching

On a POF cache, opt in separately for reads that return `PofFrame` values.

```js
const frames = cache.encoded()
const near = await frames.near({ maxEntries: 256, maxBytes: 65536 })
try {
  const rows = await near.getAll(['a', 'b'])
  const value = await near.get('a')
  if (value !== null) console.log(value.toBuffer(), rows.size, near.stats.hits)
} finally {
  await near.close()
}
```

The front uses typed keys and validates the complete frame before admission.
It never constructs application values. Hits can share an immutable frame and
each `toBuffer()` returns a copy. A stored POF null (`1564`) consumes a slot.
Missing entries do not. The byte limit counts key and value frames including
both external markers. A stored type unknown to JS can still require registration
on the server when the storage format differs.

Use `frames` or `cache` for writes. Both invalidate local entries before dispatch
and on completion, including failures. Direct reads and `cache.hasEntry(key, value)`
go to the server. A typed `cache.near()` handle has separate entries and counters.
Closing either handle leaves the other usable. The same [eventual consistency,
invalidation and lifetime rules](README.md#near-caches) apply to both.

## Control compatibility

The [builder tests](test/pof-support-tests.js) cover every static method on the
four factories. Supported entries below use Java type IDs and indexed fields.
See the [wire layouts](test/pof/README.md#supported-controls) for details.
Unsupported builders throw a local `TypeError` identifying the control category.
An unsupported nested control also fails the enclosing request.

| Factory | Supported | Missing POF codecs |
| --- | --- | --- |
| `Filters` | `all`, `always`, `any`, `between`, `equal`, `event`, `greater`, `greaterEqual`, `in`, `isNotNull`, `isNull`, `less`, `lessEqual`, `never`, `not`, `notEqual`, `present`, `arrayContains`, `arrayContainsAll`, `arrayContainsAny`, `contains`, `containsAll`, `containsAny`, `like`, `regex` | — |
| Filter composition | `and`, `or`, `xor`, `forKeys`, outermost `associatedWith` queries | `PredicateFilter` |
| `Extractors` | `identity`, `identityCast`, `extract` for properties or no-argument methods, `chained`, `compose`, `andThen`, `multi`, `key`, `pof` | Parameterized extraction |
| `Processors` | `extract`, `conditionalPut`, `conditionalPutAll`, `conditionalRemove`, `increment`, `multiply`, `nop`, `preload`, `touch`, `update`, `versionedPut`, `versionedPutAll`, `when`, `andThen` | `invokeAccessor`, `invokeMutator`, `script` |
| `Aggregators` | `average`, `count`, `distinct`, `groupBy`, `max`, `min`, `priority`, `record`, `reduce`, `sum`, `top`, `andThen`, explicit Long/Double controls, comparator-backed extrema | `script` |
| Comparators | [Safe, extractor, inverse and chained comparators](README.md#ordering-query-results) | Custom POF delegates and sorting by binary entry paths |

`Processors.extract(Extractors.multi('owner,balance'))` returns an ordered array,
such as `['Ada', 42n]`. On a missing key it returns `[null, null]`. An unknown
property on an existing Account raises a server error. Collection filters compare
boxed types, so `1` and `1n` select different values.

`Filters.like` and `new filter.LikeFilter` default to no escape in JSON and POF.
For example, `'0%'` matches strings starting with zero. To retain the earlier
JS behavior, pass the digit `'0'` explicitly as the escape. Then `'0%'` matches
a literal percent sign. An escape must be one non-surrogate Java character.
The Java default `'\0'` is omitted on the wire. See the [shared fixtures](test/pof/README.md#supplemental-java-controls).

### Key and POF field extraction

`Extractors.key()` selects the whole key. Pass a property name, a dotted path
or a value extractor to inspect the materialized key, for example
`Extractors.key('tenant')`. This works with JSON and POF clients on either
storage format.

With a POF client **and POF storage**, use property indexes to read a binary
key or value and to update a field in place. For a cache with CompositeKey
(tenant at 0, id at 1) and Account (owner at 0, balance at 1, currency at 2) use

```js
const { extractor, Extractors, Filters, Processors } = require('@oracle/coherence')
const id = Extractors.pof(1, 'Long').fromKey()
const balance = Extractors.pof(1, 'Long')
const projection = Extractors.multi([id, Extractors.pof(0, 'String'), balance])
const [keyId, owner, oldBalance] = await accounts.invoke(key, Processors.extract(projection))
const selected = await accounts.keys(Filters.greater(balance, 41n))
await accounts.invoke(key, Processors.update(new extractor.PofUpdater(1), 43n))
```

`Extractors.key(Extractors.pof(1, 'Long'))` also targets the binary key.
Use a path of 1–64 nonnegative indexes below 2147483647 for nested values.
For example, `[0, 1]` selects the balance in the first Account in a list.
Use the same path with `PofUpdater`. A binary extractor needs the entry, so
place it first in a chain or directly in a projection.

The optional hint accepts `Short`, `Integer`, `Long`, `Float`, `Double`,
`Boolean`, `Octet`, `Binary` or `String`. Without a hint, a compact integer
can return `1` even for a Long field. Use `'Long'` to get `1n`. On an existing
entry an absent field returns null without a hint and can return a primitive
default with a hint, such as 0 for Integer. A single extraction on a missing
entry returns null.

JSON serialization rejects binary paths locally. The v0 protocol does not
advertise the storage format. With a POF client on Java storage a single
binary extraction or update raises a server error. Use ordinary property
extractors and updaters there.

### Aggregation results

With POF, `sum` and `average` return a decimal.js value or null for an empty
input. The exported `PofDecimal` type includes the original Java `scale` and
`unscaled` bigint, even when decimal.js would hide trailing zeros. For example,
`12.50` has scale 2 and unscaled value `1250n`. TypeScript callers can specify
`cache.aggregate<PofDecimal | null>(Aggregators.sum('balance'))`. The JSON
path keeps its existing numeric conversions.

`min` and `max` preserve boxed Long results as bigint. Java BigDecimalSum
converts Long operands through double on the tested releases. For inputs
2⁶⁰ + 1 and 2⁶⁰ the server returned 2⁶¹. JS preserves that answer as received.
Use `Aggregators.longSum(extractor)` for an exact signed 64-bit total when
that Java arithmetic is appropriate. Existing `sum` and `average` are unchanged.

The following controls work with POF and with JSON on deployments that include
the [Coherence #264 aliases](https://github.com/oracle/coherence/issues/264#issuecomment-8262834402).

| Aggregators | Result | Java arithmetic |
|---|---|---|
| `longSum`, `longMin`, `longMax` | `bigint` or null | `longValue()`, signed 64-bit sums wrap on overflow |
| `doubleSum`, `doubleAverage`, `doubleMin`, `doubleMax` | `number` or null | `doubleValue()`, binary floating-point precision |

All ignore null operands and return null for empty or all-null selections.
Long conversion truncates floating-point fractions. For example, `longSum`
of 2⁶⁰ + 1 and 2⁶⁰ returns 2⁶¹ + 1, while Long.MAX_VALUE plus 1 returns
Long.MIN_VALUE. Priority, composite and grouped aggregations preserve these
result types. JSON Long results always use `bigint`, including small integers.
Servers without the aliases report an error on JSON requests.

The server implementation determines the result for an infinity-only input.
For a single positive infinity, `doubleMin` on the qualified CE 14.1.2 and
15.1.1 builds returns `Number.MAX_VALUE`. The qualified CE 26.1, 26.10 and
27.01 builds return positive infinity. Both serializers preserve that result.

The tested CE 14.1.2-0-10 and 15.1.1-0-6 `DoubleMax` implementations start at
positive `Double.MIN_VALUE`, so a nonempty negative-only or zero-only selection
returns that positive minimum instead of its maximum. The tested CE 26.1.0-0-0,
26.10 and 27.01 build 86 implementations return the correct result. JS preserves
the server result; it does not detect versions or compensate for this defect.

`Aggregators.comparableMin<R>(extractor, comparator)` and `comparableMax<R>`
work on JSON and POF and return an extracted value or null. Supply a built-in
`SafeComparator`, `InverseComparator`, `ExtractorComparator` or a chain of them.
The comparator sees the extracted, materialized values, not their entries;
key and binary-path comparator extractors are unsupported. Null extracted
values are skipped regardless of comparator null ordering. For example,
`Aggregators.comparableMin<string>(Extractors.identity(), new InverseComparator())`
returns the greatest non-null string in natural order. Both new families are
outside the qualified continuous-aggregation set.

`distinct`, `top` and composites return arrays. `groupBy` and `reduce` return
JS Maps, including null keys and distinct Integer and Long keys. Standard
JS object identity applies to object keys. Use a single grouping extractor.
`Aggregators.top(2).orderBy('balance').ascending()` ranks whole records.
`Aggregators.top(2).extract('balance')` returns the two largest balances.
Priority timeouts must be safe integer milliseconds, with -1 for no timeout
and 0 for the default.

### Query plans

Use `Aggregators.record()` for an EXPLAIN estimate. To measure the work the
server performs, run TRACE with the same filter. For example, with a POF
cache of the Accounts registered above, the following TypeScript reads the
input and output key counts at each top-level step.

```ts
import { aggregator, Aggregators, Filters, type QueryRecord } from '@oracle/coherence'

const filter = Filters.greater('balance', 42n)
const trace = Aggregators.record(aggregator.RecordType.TRACE)
const plan = await cache.aggregate<QueryRecord>(filter, trace)
for (const partial of plan.results) {
  for (const step of partial.steps) {
    console.log(partial.partitions, step.filter, step.keySetSizePre, step.keySetSizePost)
    console.log(step.indexLookupRecords, step.durationMillis)
  }
}
```

A POF `QueryRecord` is immutable. Its `type` is the requested
`aggregator.RecordType`. Each partial reports the service's `partitionCount`,
sorted partition IDs and steps. Coherence may combine equivalent partials.
Inspect `subSteps` for compound filters and `indexLookupRecords` for each
extractor, index description (null if absent) and ordered flag. Durations
are `bigint` milliseconds, including Java's sentinel values. TRACE can
report a residual scan as a separate step after an index lookup.

Use the recorder on its own, with a filter or over the whole cache. Native
POF rejects explicit keys, key-set filters, associated-key scopes and
nested recorders. JSON retains its existing result shape.

### Entry processors

Use `Processors.increment(null, 1n)` for a whole Long value and
`Processors.increment('score', 1)` for an Integer property. A final `true`
requests the old value. `Processors.update('nested.score', 0)` uses property
updaters. Method calls in updater names are unsupported. Composite processors
return results in order, including nulls. Conditional put and remove default to
returning the current value when the predicate fails. Both POF and JSON now
honor an explicit `false`.

Register `versionable: true` only for a class whose Java peer implements
`com.tangosol.util.Versionable`. The peer checks and increments the application
version. The POF schema version and `evolvable` setting are independent of it.
See the [Item binding](test/pof/item.js) and [conflict test](test/pof/processor-live-tests.js).

A successful `invokeAll` may omit keys, for example when a condition fails.
A returned null result still has a key. If the RPC reports an error, the client
discards partial results. Changes may already have committed on the server.
Some v0 servers can complete a failing processor batch without reporting the
failure. Check the stored values before retrying a non-idempotent mutation.

### Vector search

Use a POF session with a vector-capable server.
The [interop tests](test/pof/vector-live-tests.js) cover both protocols.
The original v0 checks covered POF and Java storage on CE 15.1.1-0-6, 26.1.0-0-0, 26.10 and
27.01-SNAPSHOT build 68. CE 14.1.2 lacks the vector classes. The client
cannot discover server registrations on v0 and propagates server errors.

```js
const { Session, BinaryQuantIndex, DocumentChunk, FloatVector,
  SimilaritySearch, Filters } = require('@oracle/coherence')

async function nearest (cacheName) {
  const session = new Session({ format: 'pof' })
  try {
    const cache = session.getCache(cacheName)
    const query = new FloatVector([1, 0])
    await cache.set(1n, new DocumentChunk('one', { page: 1 }, query))
    await cache.set(2n, new DocumentChunk('two', { page: 2 }, new FloatVector([0, 1])))
    const index = new BinaryQuantIndex('vector')
    await cache.addIndex(index)
    try {
      const results = await cache.aggregate(new SimilaritySearch('vector', query, 2))
      for (const row of results) console.log(row.key, row.distance, row.value?.text)
      return await cache.aggregate(new SimilaritySearch('vector', query, 1, {
        algorithm: 'cosine', filter: Filters.equal('text', 'two'), bruteForce: true
      }))
    } finally {
      await cache.removeIndex(index)
    }
  } finally {
    await session.close()
  }
}
```

- Use `Extractors.identity()` to search directly stored vectors. A property
  name or a chained extractor selects a single vector in a record. Store vectors
  of the same type and dimension as the query. Limit results to a positive
  signed 32-bit count. The server orders the returned `QueryResult<K, V>[]`.
  Each row retains the distance, typed cache key and original value or null.
- `FloatVector` copies numbers into a finite `Float32Array`. `ByteVector` accepts
  signed integers from −128 through 127 or the bits in a `Uint8Array` or `Buffer`.
  `BitVector` takes little-endian Java BitSet bytes. It trims high zero padding
  and stores whole 64-bit words. An all-zero bit vector can be stored but cannot
  be used as a query.
- A version-zero `DocumentChunk` carries text, an optional float vector and a
  plain metadata object with string keys and supported POF values. Use `bigint`
  for Long metadata. Vectors and documents are values only.
- Choose `cosine` (default), `innerProduct` or `l2Squared`. The client rejects
  `ByteVector` with `l2Squared` on all servers because
  [CE 15.1.1-0-6 can reverse rankings](https://github.com/oracle/coherence/issues/239)
  and the cache protocol cannot establish a safe version cutoff.
- `bruteForce: true` requests an exact scan. Binary quantization is approximate.
  The optional second argument to `BinaryQuantIndex` is a positive oversampling
  factor, default 3. HNSW requires a separate Java module and registration 959
  and is unsupported. The new types reject JSON serialization.

### Listener filters

Use `Filters.event(predicate, mask)` for explicit transition masks. Its default
is KEYSET (`0x1d`). Passing a plain predicate to `addMapListener` requests ALL
(`0x07`). A values view subscribes to `0x14` lite before `0x29` full and waits for
each acknowledgement. On a stream gap, refresh from the server after readiness.
No replay is promised. Keep natural ordering tests separate from property-based
sorting, which has [server limitations](https://github.com/oracle/coherence/issues/228).

## Reproduce the checks

The [test instructions](test/pof/README.md) cover offline verification and the
split-member command with `--live`. They use the [Java S1 1.1.0, S2 and S3 sources](https://github.com/oracle/coherence/tree/a2163b9e3d960a980196788d77a8d71c0c643625/prj/test/functional/grpc-client-tck).
The pinned manifest SHA-256 is
`dfff94c06b9dc453cb5e7ffbdc80435aeb95841a749d1aa83bb58c6ebdda3c19`.

The offline checks include malformed, truncated and double-framed values.
Live negative cases include unregistered type 10003 and a String in Account's
Long field. Matching POF storage retained these opaque values, while typed reads
failed. Java storage rejected the invalid overwrites, kept the prior mapping
and accepted a subsequent valid write. Test class registrations and serializer
allowlists are confined to the disposable fixture.
