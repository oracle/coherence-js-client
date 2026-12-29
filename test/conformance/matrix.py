# Copyright (c) 2026 Oracle and/or its affiliates.
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.

"""Independent Java/JS baseline for the joint peer runner. Emit JSON Lines."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

import scenarios
import transfer

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
REVISION = "a2163b9e3d960a980196788d77a8d71c0c643625"
DIGEST = "dfff94c06b9dc453cb5e7ffbdc80435aeb95841a749d1aa83bb58c6ebdda3c19"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixtures", type=Path)
    parser.add_argument("classpath", type=Path)
    parser.add_argument("--transfer-only", action="store_true", help="run only the two-storage index checks")
    parser.add_argument("--strict-index", action="store_true", help="require direct lookup even on pre-#244 builds")
    args = parser.parse_args()
    fixtures = args.fixtures.resolve()
    if os.environ.get("CE_FIXTURE_REVISION", REVISION) != REVISION:
        raise ValueError("Unexpected Java fixture revision")
    manifest = fixtures / "pof/manifest.json"
    if hashlib.sha256(manifest.read_bytes()).hexdigest() != DIGEST:
        raise ValueError("Expected the pinned Java S1 1.1.0 manifest")
    sys.path.insert(0, str(HERE.parent / "pof"))
    sys.path.insert(0, str(fixtures / "live"))
    import run as s2
    import interop

    deps = args.classpath.read_text().strip()
    core, = [Path(p) for p in deps.split(os.pathsep)
             if Path(p).name.startswith("coherence-") and Path(p).name[10:11].isdigit()]
    tag = os.environ.get("COHERENCE_VERSION")
    if tag and core.name != f"coherence-{tag}.jar":
        raise ValueError(f"Expected core for {tag}, found {core.name}")
    node = subprocess.check_output(["node", "-v"], text=True).strip()
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    print(json.dumps(dict(scenario="environment", client="js", revision=commit, node=node,
                          protocol="v0", fixture=REVISION, unsupported=["gRPC v1", "JSON POF remainder edit"],
                          manifestSha256=DIGEST, ce=core.name, tag=tag or core.stem[len("coherence-"):],
                          coreSha256=hashlib.sha256(core.read_bytes()).hexdigest(),
                          image=os.environ.get("CE_IMAGE_DIGEST"))), flush=True)
    with tempfile.TemporaryDirectory() as temp:
        member = HERE / "IndexMember.java"
        if args.transfer_only:
            transfer.run(s2, s2.compile_fixture(deps, temp, [member]), core, args.strict_index)
            return
        recovery = s2.MAIN / "java/grpc/client/interop/recovery"
        cp = interop.compile_fixture(s2, deps, temp, [
            recovery / "InteropBarriers.java", recovery / "InteropReferenceCache.java", HERE / "Peer.java",
            s2.MAIN / "java/grpc/client/interop/PortableFixtures.java", member,
        ])
        # Binary key extraction and the delegated tenant lookup share the S1 key.
        interop.add_key(s2, temp)
        with s2.cluster(cp, "grpc.client.interop.Peer") as members:
            events = json.loads(manifest.read_bytes())["view"]["events"]
            for service in ("pof", "java"):
                for wire in ("json", "pof"):
                    scenarios.scores(members[0], s2.HOST, members[2], service, wire, events)
                scenarios.evolution(members[0], s2.HOST, members[2], service)
            interop.measure(s2, members, core.name, include_json_java=True)
            address = f"{s2.HOST}:{members[2]}"
            env = dict(os.environ, COHERENCE_SERVER_ADDRESS=address, S1_MANIFEST=str(manifest))
            interop.associations(s2, members[0], env)
            interop.conformance_tests(core.name, env, deps)
            subprocess.run(["node", HERE / "stress.js"], cwd=ROOT, env=env, timeout=195, check=True)
            subprocess.run(["node", HERE / "json-lists.js"], cwd=ROOT, env=env, timeout=90, check=True)
        transfer.run(s2, cp, core, args.strict_index)


if __name__ == "__main__":
    start = time.monotonic()
    try:
        main()
    except Exception as error:
        print(json.dumps(dict(scenario="failure", protocol="v0", error=str(error),
                              ms=(time.monotonic() - start) * 1000)), flush=True)
        raise
