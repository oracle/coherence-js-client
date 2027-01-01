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

* Each session owns one connection. It offers Messaging 3, CacheService 1
  and NamedCache 10. Channel zero can use the server's initial v4 factory.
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

Use a dedicated test cache with no unsolicited events. Frames are bounded
to 16 MiB and the ordinary application POF limit remains 4 MiB. Key association,
listeners and other services are separate [epic #338](https://github.com/oracle/coherence-js-client/issues/338)
work.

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
planned SIGKILL. CI runs both Java scripts on every supported Node line.
