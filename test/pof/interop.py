# Copyright (c) 2026, 2027 Oracle and/or its affiliates.
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.

"""Run the JS v0 driver with the shared S2 split-member counters."""

import argparse
import hashlib
import json
import os
import uuid
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent

# Exact affected classes independently reproduced by JS and Go. Unknown classes
# run the strict checks; this controls tests only, never client dispatch.
AFFECTED_BINARY_PUT_ALL = {
    "fe775c9ba2bcab41ecc6e0abe73fff18559028bbceb9caebf7df7b3d8e40a68e",
    "6296708b700656d648bb17a204a3fb57032bb7aa4317d6f2212ad1d140650123",
    "197f08ba11ae711433c10fa5170d57ee5196071d4b0cb801993ab87840c8d1c3",
}


def binary_put_all(deps):
    core, = [p for p in deps.split(os.pathsep)
             if Path(p).name.startswith("coherence-") and Path(p).name[10:11].isdigit()]
    with zipfile.ZipFile(core) as jar:
        digest = hashlib.sha256(jar.read("com/tangosol/util/ConverterCollections$ConverterMap.class")).hexdigest()
    return digest not in AFFECTED_BINARY_PUT_ALL


def numeric_support(deps):
    """Choose live expectations by the actual core aliases and native extrema implementations."""
    core, = [p for p in deps.split(os.pathsep)
             if Path(p).name.startswith("coherence-") and Path(p).name[10:11].isdigit()]
    with zipfile.ZipFile(core) as jar:
        declarations = jar.read("META-INF/type-aliases.properties").decode("latin-1").splitlines()
        names = ("LongSum", "LongMin", "LongMax", "DoubleSum", "DoubleAverage", "DoubleMin", "DoubleMax")
        aliases = [line.strip() for line in declarations if line.strip().split("=")[0] in
                   {prefix + name for prefix in ("aggregator.", "util.aggregator.") for name in names}]
        if aliases:
            expected = [line for name in names for line in (
                f"aggregator.{name}=util.aggregator.{name}",
                f"util.aggregator.{name}=com.tangosol.util.aggregator.{name}")]
            assert sorted(aliases) == sorted(expected), aliases
        env = {"CE_JSON_NUMERIC": str(bool(aliases)).lower()}
        for op in ("Min", "Max"):
            digest = hashlib.sha256(jar.read(f"com/tangosol/util/aggregator/Double{op}.class")).hexdigest()
            print(f"Numeric Double{op} class SHA-256: {digest}", file=sys.stderr)
            env["CE_DOUBLE_" + op.upper() + "_CLASS"] = digest
        return env


def compile_fixture(s2, deps, temp, extras):
    """Regenerate the Java fixtures and independently verify edited records on this classpath."""
    suites = ["BetweenFixtures", "KeyIdentityFixtures", "TypeFixtures", "FutureFixtures", "UniformFixtures",
              "AssociationFixtures", "HierarchyFixtures", "RecorderFixtures", "ProjectionFixtures", "ExtendFixtures",
              "ReferenceFixtures", "OpaqueFixtures", "NumericFixtures", "AggregateResultFixtures", "NestedNumericFixtures",
              "EmptyProcessorMapFixtures"]
    sources = [HERE / (name + ".java") for name in suites]
    cp = s2.compile_fixture(deps, temp, [*extras, HERE / "AssociationPeer.java", HERE / "EvolutionFixtures.java",
                                      HERE / "OpaqueEvolution.java", *sources])
    # Keep the exact resource path expected by Python's Java generator.
    config = Path(temp) / "tests/fixtures/pof/association-pof-config.xml"
    config.parent.mkdir(parents=True)
    config.write_bytes((HERE / config.name).read_bytes())
    for script, verifier in [
        ("evolution.js", "EvolutionFixtures"),
        ("future.js", "FutureFixtures"),
        ("uniform.js", "UniformFixtures"),
        ("hierarchy.js", "HierarchyFixtures"),
        ("opaque.js", "OpaqueFixtures"),
    ]:
        frames = subprocess.check_output(["node", HERE / script], text=True, timeout=30).split()
        subprocess.run(["java", "-cp", cp, "grpc.client.interop." + verifier, *frames],
                       check=True, timeout=60, stdout=sys.stderr)
        print(f"Verified {len(frames)} {verifier} edits in Java", file=sys.stderr)
    frames = subprocess.check_output(["node", HERE / "opaque.js", "--typed"], text=True, timeout=30).split()
    subprocess.run(["java", "-cp", cp, "grpc.client.interop.OpaqueEvolution", *frames],
                   check=True, timeout=60, stdout=sys.stderr)
    for name in suites:
        actual = subprocess.check_output(["java", "-cp", cp, "grpc.client.interop." + name], timeout=60)
        extension = ".tsv" if name in ("AggregateResultFixtures", "NestedNumericFixtures", "EmptyProcessorMapFixtures") else ".hex"
        if actual != (HERE / (name + extension)).read_bytes():
            raise ValueError(f"Unexpected Java {name} frames")
        print(f"Verified Java {name}", file=sys.stderr)
    return cp


def add_key(s2, temp, *, versionable=False):
    # Extend the temporary registry and keep S2's instrumented Account.
    config = Path(temp) / "grpc/client/interop/conversion/pof-config.xml"
    mapping = ET.parse(config)
    registry = ET.parse(s2.MAIN / "resources/grpc/client/interop/pof-config-v2.xml")
    key = registry.find(".//{*}user-type[{*}type-id='10001']")
    if key is None:
        raise ValueError("Missing S1 CompositeKey")
    types = mapping.find("{*}user-type-list")
    types.append(key)
    routes = ET.parse(HERE / "association-pof-config.xml")
    types.extend(routes.findall(".//{*}user-type"))
    if versionable:
        # The shared processor fixture is POF-only. Leave Java serialization policy alone.
        namespace = "{http://xmlns.oracle.com/coherence/coherence-pof-config}"
        item = ET.SubElement(types, namespace + "user-type")
        ET.SubElement(item, namespace + "type-id").text = "10005"
        ET.SubElement(item, namespace + "class-name").text = "grpc.client.interop.ProcessorFixtures$Item"
    ET.register_namespace("", "http://xmlns.oracle.com/coherence/coherence-pof-config")
    ET.register_namespace("xsi", "http://www.w3.org/2001/XMLSchema-instance")
    config.chmod(0o600)
    mapping.write(config, encoding="utf-8")


def exchange(s2, members, manifest):
    storage, _, port = members
    name = "pof-peer-" + uuid.uuid4().hex
    vectors = {v["id"]: v["framedHex"] for v in manifest["vectors"]}
    keys = [("integer", "integer-one", 43), ("long", "long-one", 43),
            ("boolean", "boolean-true", 44), ("composite", "composite-key", 43)]
    for key, vector, _ in keys:
        result = storage.request(f"exchange {name} {key} - 42", "KEY")
        if result.split()[0] != vectors[vector]:
            raise AssertionError(f"Unexpected {key} frame: {result}")
        print(key, result, file=sys.stderr)
    print(s2.run_operation(["node", HERE / "frame-live.js", s2.HOST, port, name]), file=sys.stderr)
    for key, _, balance in keys:
        storage.request(f"exchange {name} {key} {balance} remove", "KEY")
        storage.request(f"exchange {name} {key} - get", "KEY")


def measure(s2, members, core, *, include_json_java=False):
    for mode in ("typed", "encoded", "json"):
        def invoke(name, op):
            return s2.run_operation(["node", HERE / "live.js", s2.HOST, members[2], name, op, mode])

        wire = "json" if mode == "json" else "pof"
        services = ["pof"] if mode == "json" and not include_json_java else ["pof", "java"]
        for service in services:
            s2.measure(members, "js-" + mode, "v0", wire, service, invoke, core)


def associations(s2, storage, env):
    """Let JS inspect actual placement and issue peer writes from the storage JVM."""
    with subprocess.Popen(["node", HERE / "association-live.js"], text=True, env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        try:
            js = s2.Member(process, "js")
            command = js.request(None, "ROUTE")
            while command != "done":
                reply = storage.request("route " + command, "ROUTE")
                command = js.request(reply, "ROUTE")
            if process.wait(timeout=10):
                raise RuntimeError("JS association checks failed")
        finally:
            if process.poll() is None:
                process.kill()


def continuous_support(deps):
    """Expected capability on the homogeneous test cluster, independent of client negotiation."""
    request = "com/oracle/coherence/grpc/messages/cache/v1/ContinuousAggregationRequest.class"
    for jar in deps.split(os.pathsep):
        if Path(jar).name.startswith("coherence-grpc-"):
            with zipfile.ZipFile(jar) as archive:
                if request in archive.namelist():
                    return True
    return False


def limit_pages(deps):
    # Only the published build 82 Netty service has been qualified here for #248.
    name = "com/oracle/coherence/grpc/proxy/NettyNamedCacheService.class"
    for jar in deps.split(os.pathsep):
        if Path(jar).name.startswith("coherence-grpc-proxy-"):
            with zipfile.ZipFile(jar) as archive:
                if name in archive.namelist():
                    return hashlib.sha256(archive.read(name)).hexdigest() == \
                        "c7c6f81c4ae5db4e6d471d14d7be767987a12578a1199d3df3941a6f04ddbe1f"
    return False


def conformance_tests(core, env, deps):
    proxy, = [p for p in deps.split(os.pathsep) if Path(p).name.startswith("coherence-grpc-proxy-common-")]
    with zipfile.ZipFile(proxy) as jar:
        fixed = "com/oracle/coherence/grpc/proxy/common/v0/SortedResultHelper.class" in jar.namelist()
    if not fixed:
        print("Skipping sorted object, null and signed number cases before oracle/coherence#228", file=sys.stderr)
    bulk = binary_put_all(deps)
    if not bulk:
        print("Known oracle/coherence#255 class: skipping v1 POF-to-Java binary bulk writes and their mixed-key repair seed", file=sys.stderr)
    env = dict(env, CE_SORTED_RESULTS=str(fixed).lower(), CE_CONTINUOUS=str(continuous_support(deps)).lower(),
               CE_BINARY_PUT_ALL=str(bulk).lower(), **numeric_support(deps))
    files = ["test/pof/encoded-live-tests.js", "test/pof/width-live-tests.js", "test/pof/path-live-tests.js"]
    files.append("test/pof/query-live-tests.js")
    files.extend(["test/pof/comparator-live-tests.js", "test/pof/query-stream-live-tests.js"])
    files.extend(["test/pof/like-live-tests.js", "test/pof/event-metadata-live-tests.js"])
    files.extend(["test/pof/between-live-tests.js", "test/pof/index-live-tests.js"])
    files.extend(["test/pof/key-identity-live-tests.js", "test/pof/types-live-tests.js", "test/pof/tagged-live-tests.js"])
    files.extend(["test/pof/view-predicates-live-tests.js", "test/pof/view-repairs-live-tests.js"])
    files.extend(["test/pof/key-view-live-tests.js", "test/pof/projected-view-live-tests.js"])
    files.extend(["test/pof/view-changes-live-tests.js", "test/pof/view-index-live-tests.js"])
    files.append("test/pof/view-options-live-tests.js")
    files.extend(["test/pof/continuous-aggregation-live-tests.js", "test/pof/cache-v1-live-tests.js"])
    files.append("test/pof/bulk-key-live-tests.js")
    files.append("test/pof/empty-selector-live-tests.js")
    files.append("test/pof/conditional-put-live-tests.js")
    files.append("test/pof/listener-union-live-tests.js")
    files.append("test/pof/near-ack-live-tests.js")
    files.append("test/pof/query-selection-live-tests.js")
    files.append("test/pof/processor-operand-live-tests.js")
    files.append("test/pof/control-array-live-tests.js")
    files.append("test/pof/processor-chain-live-tests.js")
    files.append("test/pof/composite-result-live-tests.js")
    files.append("test/pof/json-guard-live-tests.js")
    files.append("test/pof/json-filter-role-live-tests.js")
    files.append("test/pof/nested-numeric-live-tests.js")
    files.append("test/pof/empty-processor-map-live-tests.js")
    files.append("test/pof/versioned-values-live-tests.js")
    files.append("test/pof/json-target-live-tests.js")
    files.append("test/pof/bulk-target-live-tests.js")
    files.append("test/pof/bulk-expiry-live-tests.js")
    files.append("test/pof/event-mask-live-tests.js")
    files.append("test/pof/required-extractor-live-tests.js")
    files.append("test/pof/reducer-key-live-tests.js")
    files.append("test/pof/aggregate-integrity-live-tests.js")
    files.append("test/pof/aggregate-values-live-tests.js")
    files.extend(["test/pof/opaque-live-tests.js", "test/pof/numeric-live-tests.js"])
    files.extend(["test/pof/readers-live-tests.js", "test/pof/extend-live-tests.js"])
    if fixed and limit_pages(deps):
        files.append("test/pof/page-live-tests.js")
    files.extend(["test/pof/hierarchy-live-tests.js", "test/pof/projection-live-tests.js"])
    # The 14.1.2 line has no CE vector classes or registrations.
    if core.startswith("coherence-14.1.2-"):
        print("Skipping POF vector search on CE 14.1.2", file=sys.stderr)
    else:
        files.append("test/pof/vector-live-tests.js")
    subprocess.run([
        "node", "node_modules/mocha/bin/mocha.js", "--exit", *files,
    ], env=env, cwd=HERE.parents[1], stdout=sys.stderr, check=True, timeout=150)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixtures", type=Path, help="grpc-client-tck/fixtures directory")
    parser.add_argument("classpath", type=Path, help="CE dependency classpath file")
    parser.add_argument("--live", action="store_true", help="run JS interoperability tests after measurement")
    parser.add_argument("--binary-put-all-only", action="store_true",
                        help="run strict bulk-key regressions on both protocols and stores without legacy exclusions")
    args = parser.parse_args()
    sys.path.insert(0, str(args.fixtures.resolve() / "live"))
    import run as s2

    raw = (args.fixtures / "pof/manifest.json").read_bytes()
    if hashlib.sha256(raw).hexdigest() != "dfff94c06b9dc453cb5e7ffbdc80435aeb95841a749d1aa83bb58c6ebdda3c19":
        raise ValueError("Expected pinned S1 1.1.0")
    deps = args.classpath.read_text().strip()
    core, = [Path(p).name for p in deps.split(os.pathsep)
             if Path(p).name.startswith("coherence-") and Path(p).name[10:11].isdigit()]
    with tempfile.TemporaryDirectory() as temp:
        extras = [
            s2.MAIN / "java/grpc/client/interop/PortableFixtures.java", HERE / "KeyPeer.java",
        ]
        if args.live:
            extras.append(HERE / "ProcessorFixtures.java")
        if args.binary_put_all_only:
            cp = s2.compile_fixture(deps, temp, [*extras, HERE / "AssociationFixtures.java", HERE / "AssociationPeer.java"])
        else:
            cp = compile_fixture(s2, deps, temp, extras)
        add_key(s2, temp, versionable=args.live)
        with s2.cluster(cp, "grpc.client.interop.KeyPeer") as members:
            if args.binary_put_all_only:
                env = dict(os.environ, COHERENCE_SERVER_ADDRESS=f"{s2.HOST}:{members[2]}", CE_BINARY_PUT_ALL="true")
                subprocess.run(["node", "node_modules/mocha/bin/mocha.js", "--exit", "test/pof/bulk-key-live-tests.js"],
                               env=env, cwd=HERE.parents[1], stdout=sys.stderr, check=True, timeout=180)
                return
            exchange(s2, members, json.loads(raw))
            port = members[2]
            measure(s2, members, core)
            if args.live:
                env = dict(os.environ, COHERENCE_SERVER_ADDRESS=f"{s2.HOST}:{port}",
                           S1_MANIFEST=str(args.fixtures.resolve() / "pof/manifest.json"))
                associations(s2, members[0], env)
                conformance_tests(core, env, deps)
                subprocess.run([
                    "node", "node_modules/mocha/bin/mocha.js", "--exit",
                    "test/pof/live-tests.js", "test/pof/control-live-tests.js",
                    "test/pof/aggregation-live-tests.js", "test/pof/processor-live-tests.js",
                    "test/pof/event-control-live-tests.js", "test/map-listener-pof-tests.js",
                    "test/map-encoded-tests.js", "test/pof/view-live-tests.js", "test/pof/near-live-tests.js",
                ], env=env, cwd=HERE.parents[1], stdout=sys.stderr, check=True, timeout=180)


if __name__ == "__main__":
    main()
