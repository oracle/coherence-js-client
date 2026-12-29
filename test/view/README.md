# Continuous Query Cache examples and measurements

Run from the repository root with a gRPC server available. Set
`COHERENCE_SERVER_ADDRESS` if the server is outside `localhost:1408`.
Each script creates a unique cache, closes its view and cleans up.

```sh
npm run compile
node_modules/.bin/tsc -p test
bash bin/test-declarations.sh
node test/view/example.js
node --experimental-strip-types test/view/example.mts
node test/view/churn.js
```

The TypeScript check compiles the example and [consumer assertions](types.ts)
against the generated declarations. It fails if a prohibited write type-checks.
The shell script repeats the checks with the Node-only ES2022 library and
the active Node major's typings. Run it after `npm run compile` on Node 22,
24 or 26. The build uses Node 22 typings. Locked development aliases for
24 and 26 let CI check the same declarations against newer event types.
Neither declaration check needs a server.
The [live tests](../pof/README.md) exercise disconnects and concurrent writers.

## Comparing write churn

[churn.js](churn.js) starts each run with 256 rows. An independent writer
updates 64 keys in 32 waves of eight concurrent writes, moving entries in and
out of the predicate. After each write the reader either materializes a fresh
filtered query or looks up the key in the local view. Local reads can lag.
The view measurement includes waiting for the final image to converge.
Both paths check the final contents against the same model and a server query.

The script counts actual gRPC v0 entry queries, excluding initial load and
final validation. It reports elapsed time and event-loop delay in milliseconds
using Node's `monitorEventLoopDelay` at 1 ms resolution. Each run prints JSON.
Use the same machine and server for both paths. Scheduling, load and how many
events coalesce into each query affect the results. See the [API and consistency
guarantees](../../README.md#continuous-query-caches).
