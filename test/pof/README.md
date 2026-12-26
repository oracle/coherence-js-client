# Native POF checks

Run `npm ci` and `npm run compile` from the JS client root. The offline checks use
[the Java S1 pack at 89656f3](https://github.com/oracle/coherence/blob/89656f317bf7121324f815edb1d4494afb2fc365/prj/test/functional/grpc-client-tck/fixtures/pof/manifest.json).
The verifier checks the manifest digest before generating frames from the semantic inputs.

```sh
node_modules/.bin/mocha test/pof-tests.js test/pof-session-tests.js --exit
node test/pof/verify.js < "$S1_MANIFEST" > js-frames.json
```

## Live gRPC v0 checks

Use a disposable CE conversion fixture with a plaintext proxy on its own port, default scope,
and the `grpc/client/interop/conversion` cache and POF configs. The `pof-*` service uses
`ConfigurablePofContext` and `java-*` uses `DefaultSerializer`. Register the fixture's
`grpc.client.interop.conversion.Account` (ID 10002, version 2) in the fixture JVMs, including
its test-only Java serialization allowlist entry. Leave production policy unchanged.
The [JS binding](account.js) uses String, Long and String at indexes 0, 1 and 2.

```sh
export COHERENCE_SERVER_ADDRESS="$HOST:$PORT"
node_modules/.bin/mocha test/pof/live-tests.js --exit
```

The live suite allocates random cache names. It exercises both storage services, including
independent sessions, numerically distinct keys, decoding failures, lifecycle and a key listener.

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
