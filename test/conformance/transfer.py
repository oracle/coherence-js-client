# Copyright (c) 2026 Oracle and/or its affiliates.
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.

"""Coordinate one real primary transfer on each S2 storage service."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid
import zipfile

HERE = Path(__file__).resolve().parent
TRANSFER = "com/tangosol/coherence/component/util/daemon/queueProcessor/service/grid/" \
           "partitionedService/PartitionedCache$TransferControl.class"

# Unpatched TransferControl bytecode observed with oracle/coherence#244.
# A new build with different bytecode must have complete unscoped indexes.
AFFECTED = {
    "9bbfb005b3b02ff642ba8ea0d17e3147d7f77d6c52f97fc14ee77bcaae85fbe6",  # 14.1.2-0-10
    "6e01e61cb6c1b9e6bc8ff02bfdbe79de47ccb2c2c2efe760b45cfeffa6717336",  # 15.1.1-0-6
    "0abe421cdffa11e5061d2627dd8858c97effe7b7768e17ce0467073a2c61139c",  # 26.1.0-0-0 and 26.10
    "e6b988b88fffb69ddcd326606f048ee605689c08b4c5ffe7b05e9ab63c261a18",  # 27.01 build 69
}


def agreement(first, second):
    # Compare all primary, backup and version triples, bracketing the second sample.
    state = first.request("pair", "STATE")
    if "moving" not in state and state == second.request("pair", "STATE") == first.request("pair", "STATE"):
        return state
    return None


def settle(first, second):
    deadline = time.monotonic() + 40
    previous, since = None, time.monotonic()
    while time.monotonic() < deadline:
        state = agreement(first, second)
        if state != previous:
            previous, since = state, time.monotonic()
        elif state and time.monotonic() - since >= 1:
            return state
        time.sleep(.05)
    raise TimeoutError("Partition assignments did not stabilize on both services")


def index_state(member, name):
    # Registration can return before the owned indexes have been published.
    # Never wait for a partial unscoped view to heal.
    deadline = time.monotonic() + 5
    while (state := member.request("index " + name, "INDEX")) == "building":
        if time.monotonic() > deadline:
            raise TimeoutError(f"Incomplete owned index on {member.role} for {name}")
        time.sleep(.01)
    return state


def exercise(s2, first, second, process, strict):
    js = s2.Member(process, "js")
    js.request(None, "JOIN")
    if "moving" in first.request("single", "STATE"):
        raise RuntimeError("Expected a single owner before the join")
    second.request("join", "JOIN")
    state = settle(first, second)
    masks = dict(zip(("pof", "java"), (s.split(":")[0] for s in state.split()), strict=True))
    commits = json.loads(first.request("commits", "COMMITS"))
    names = js.request(json.dumps(dict(masks=masks, commits=commits)), "INDEX").split()
    if len(names) != 16 or len(set(names)) != 16:
        raise RuntimeError(f"Expected 16 independent caches, got {names}")
    statuses = {}
    for name in names:
        if index_state(second, name) != "complete":
            raise RuntimeError(f"Partial index on new owner for {name}")
        status = index_state(first, name)
        legacy = not strict and name.endswith(("-removed", "-read")) and status == "partial"
        if status != "complete" and not legacy:
            raise RuntimeError(f"Unexpected original member index for {name}: {status}")
        statuses[name] = status
    groups = {store: [m.request("keys " + store, "KEYS").split() for m in (first, second)] for store in masks}
    report = json.loads(js.request(json.dumps(dict(statuses=statuses, groups=groups)), "RESULT"))
    # Each fresh cache keeps its ten keys throughout both updates and removal.
    names = report["balanced"]
    expected = {f"{store}-balanced-{field}-{order}" for store in groups
                for field in ("identity", "owner", "balance") for order in ("natural", "safe")}
    expected.update(f"{store}-balanced-balance-unordered" for store in groups)
    if set(names) != expected or len(names) != len(expected):
        raise RuntimeError(f"Expected 14 fresh balanced caches, got {names}")
    for name in names:
        for member, keys in zip((first, second), groups[name.split("-")[0]], strict=True):
            actual = member.request("local " + name, "LOCAL").split()
            if sorted(keys) != sorted(actual):
                raise RuntimeError(f"Unexpected primary keys on {member.role} for {name}: {actual}")
    process.stdin.close()
    if process.wait(timeout=10) or agreement(first, second) != state:
        raise RuntimeError("JS transfer checks failed or ownership changed after settlement")
    print("Verified native POF plans on transfer and 14 balanced caches", file=sys.stderr)
    report["ownershipSha256"] = hashlib.sha256(state.encode()).hexdigest()
    return report


def run(s2, cp, core, strict):
    with zipfile.ZipFile(core) as jar:
        digest = hashlib.sha256(jar.read(TRANSFER)).hexdigest()
    strict = strict or digest not in AFFECTED
    cluster = "js-transfer-" + uuid.uuid4().hex
    ports = s2.ports()
    main = "grpc.client.interop.IndexMember"
    with s2.member(cp, "proxy", cluster, *ports, main) as first, \
            s2.member(cp, "storage", cluster, *ports, main) as second:
        env = dict(os.environ, COHERENCE_SERVER_ADDRESS=f"{s2.HOST}:{ports[1]}")
        with subprocess.Popen(["node", HERE / "index-transfer.js"], text=True, env=env,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
            try:
                report = exercise(s2, first, second, process, strict)
            finally:
                if process.poll() is None:
                    process.kill()
        for member in (first, second):
            actual, path = member.request("core", "CORE").split(" ", 1)
            if actual != digest or not core.samefile(path):
                raise RuntimeError(f"Unexpected TransferControl on {member.role}: {actual} from {path}")
    partial = sum(r["unscoped"] == "partial" for r in report["results"])
    print(json.dumps(dict(scenario="index-transfer", protocol="v0", strict=strict,
                          transferSha256=digest, knownIssue244=partial, **report)), flush=True)
