# Copyright (c) 2026 Oracle and/or its affiliates.
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.

"""Invoke the CLI as an external coordinator would, with an independent Java peer."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import select
import subprocess
import time
import uuid

HERE = Path(__file__).resolve().parent


def equal(actual, expected):
    if actual != expected:
        raise AssertionError(f"Expected {expected!r}, got {actual!r}")


def receive(process, timeout=20):
    data = bytearray()
    until = time.monotonic() + timeout
    while not data.endswith(b"\n"):
        remaining = until - time.monotonic()
        if remaining <= 0 or not select.select([process.stdout], [], [], remaining)[0]:
            raise TimeoutError("No complete peer response before deadline")
        part = os.read(process.stdout.fileno(), 65536)
        if not part:
            raise RuntimeError(f"Peer closed stdout, status {process.poll()}")
        data.extend(part)
    return json.loads(data)


@contextmanager
def peer(host, port, name, wire, role):
    args = ["node", HERE / "peer.js", host, port, name, wire, role]
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        seq = 0

        def call(op, **fields):
            nonlocal seq
            seq += 1
            command = dict(id=str(seq), op=op, args=fields, deadlineMs=15000)
            try:
                process.stdin.write(json.dumps(command).encode() + b"\n")
                process.stdin.flush()
                reply = receive(process)
                equal(reply["id"], command["id"])
                if not reply["ok"]:
                    raise RuntimeError(str(reply))
                return reply["result"]
            except Exception as error:
                raise RuntimeError(f"{name} {wire}/{role} {command}: {error}") from error

        try:
            meta = call("hello", protocol="v0", contractVersion=1)
            equal((meta["protocol"], meta["format"], meta["role"]), ("v0", wire, role))
            equal(meta["capabilities"]["previousPresence"], "unavailable")
            yield call
            call("close")
            equal(process.wait(timeout=10), 0)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)


def eventually(read, expected):
    deadline = time.monotonic() + 8
    while True:
        observed = read()
        if observed == expected:
            return
        if time.monotonic() >= deadline:
            equal(observed, expected)
        time.sleep(0.01)


def scores(storage, host, port, service, wire, events):
    name = f"{service}-s4-{uuid.uuid4().hex}"
    start = time.monotonic()

    def java(command):
        return storage.request(f"score {name} {command}", "PEER")

    def score(value):
        return value if wire == "json" else dict(root="Integer", value=value)

    def lookup(value):
        return dict(present=True, value=score(value)) if value is not None else dict(present=False)

    predicate = dict(kind="greaterThan", threshold=score(10))
    filters = [dict(id=m, mask=m, lite=m == 20, predicate=predicate) for m in (20, 41)]
    sub = dict(subscriptionId="scores")
    with peer(host, port, name, wire, "writer") as write, peer(host, port, name, wire, "reader") as read, \
            peer(host, port, name, wire, "subscriber") as watch:
        unknown = dict(previous=dict(present=None, value=None), presenceSource="unavailable")
        equal(write("put", key="n", value=None), unknown)
        equal(write("remove", key="n"), unknown)
        equal(write("put", key="n", value=None, preflightPresence=True)["previous"], dict(present=False))
        equal(read("get", key="n"), dict(present=True, value=None))
        equal(write("remove", key="n", preflightPresence=True)["previous"], dict(present=True, value=None))
        equal(read("get", key="n"), dict(present=False))
        for scalar in ([0, False, "🥁"] if wire == "json" else [
                score(0), dict(root="Boolean", value=False), dict(root="String", value="🥁"),
                dict(root="Long", value="9007199254740993")]):
            equal(write("put", key="typed", value=scalar), unknown)
            equal(read("get", key="typed"), dict(present=True, value=scalar))
            equal(write("remove", key="typed")["previous"], dict(present=True, value=scalar))
        subscribed = watch("subscribe", **sub, filters=filters, view=True)
        equal(subscribed, dict(acknowledged=True, generation=1, subscriptions=["scores"], viewReady=True))
        generation, cursor = 1, 0

        def check(value):
            included = value is not None and value > 10
            expected = [dict(key="k", value=score(value))] if included else []
            equal(java("query 10"), "{k=" + str(value) + "}" if included else "{}")
            equal(read("query", predicate=predicate), dict(entries=expected))
            equal(read("get", key="k"), lookup(value))
            eventually(lambda: watch("nearGet", key="k"), lookup(value))
            eventually(lambda: watch("snapshot", **sub),
                       dict(generation=generation, state="ready", entries=expected))

        def change(old, new, from_java, action=None):
            nonlocal cursor
            if from_java:
                result = java("remove k" if new is None else f"put k {new}")
                equal(result, "null" if old is None else str(old))
            else:
                mutation = dict(key="k", preflightPresence=True)
                result = write("remove", **mutation) if new is None else write("put", **mutation, value=score(new))
                equal(result, dict(previous=lookup(old), presenceSource="preflight-serialized"))
                equal(java("get k"), "null" if new is None else str(new))
            if action is None:
                action = "upsert" if new is not None and new > 10 else "remove" if old and old > 10 else "ignore"
            if action != "ignore":
                mode = "insert" if old is None else "delete" if new is None else "update"
                mask = 41 if action == "upsert" else 20
                result = watch("events", **sub, generation=generation, afterSequence=cursor, waitMs=4000)
                cursor += 1
                row = dict(**sub, sequence=cursor, generation=generation, type=mode, key="k",
                           filterId=mask, mask=mask, lite=mask == 20)
                if mask == 41:
                    row.update(old=lookup(old), new=lookup(new))
                equal(result, dict(events=[row], nextSequence=cursor))
            check(new)

        for case in events:
            before, after = case["old"], case["new"]
            if before is not None:
                change(None, before, False)
            change(before, after, True, case["action"])
            # A later same-key marker detects stray events for ignored changes.
            change(after, 31, False)
            change(31, None, False)

        change(None, 12, True)
        equal(watch("interrupt", **sub), dict(generation=1, state="interrupted", reconnectHeld=True))
        equal(java("put k 13"), "12")
        ready = watch("resume", **sub)
        equal(ready, dict(generation=2, state="ready", viewReady=True, subscriptions=["scores"]))
        equal(watch("events", **sub, generation=1, afterSequence=cursor - 1)["events"][0]["sequence"], cursor)
        generation, cursor = 2, 0
        check(13)
        change(13, 0, False)
        change(0, 31, True)
        change(31, None, True)
        equal(watch("events", **sub, generation=2, afterSequence=cursor, waitMs=20), dict(events=[], nextSequence=cursor))
        equal(watch("unsubscribe", **sub)["acknowledged"], True)

        # The same transport can host a new event-only subscriber. A pending
        # drain can read the old generation while reconnect is held.
        identifier = dict(subscriptionId="events")
        equal(watch("subscribe", **identifier, filters=filters, view=False)["viewReady"], False)
        equal(java("put k 31"), "null")
        equal(watch("events", **identifier, generation=1, afterSequence=0, waitMs=4000)["nextSequence"], 1)
        equal(watch("interrupt", **identifier)["reconnectHeld"], True)
        equal(watch("events", **identifier, generation=1, afterSequence=0)["events"][0]["filterId"], 41)
        equal(watch("resume", **identifier)["viewReady"], False)
        equal(java("remove k"), "31")
        equal(watch("events", **identifier, generation=2, afterSequence=0, waitMs=4000)["events"][0]["filterId"], 20)

    print(json.dumps(dict(scenario="scores", cache=name, protocol="v0", format=wire,
                          service=service, transitions=len(events), ms=(time.monotonic()-start)*1000,
                          ok=True)), flush=True)


def evolution(storage, host, port, service):
    name = f"{service}-s4-{uuid.uuid4().hex}"
    start = time.monotonic()

    def java(command):
        return storage.request(f"account {name} {command}", "PEER")

    def account(balance):
        return dict(typeId=10002, version=2, fields=dict(owner="Ada", balance=balance, currency="EUR"))

    with peer(host, port, name, "pof", "subscriber") as watch, peer(host, port, name, "pof", "reader") as read, \
            peer(host, port, name, "pof", "writer") as write:
        sub = dict(subscriptionId="accounts")
        filters = [dict(id=41, predicate=dict(kind="always"), mask=41, lite=False)]
        equal(watch("subscribe", **sub, filters=filters, view=True)["acknowledged"], True)
        equal(java("put a 42"), "null")
        inserted = watch("events", **sub, generation=1, afterSequence=0, waitMs=4000)["events"][0]
        equal(inserted["new"], dict(present=True, value=account("42")))
        equal(watch("interrupt", **sub)["state"], "interrupted")
        equal(watch("events", **sub, generation=1, afterSequence=0)["events"], [inserted])
        equal(watch("resume", **sub)["viewReady"], True)
        equal(watch("snapshot", **sub)["entries"], [dict(key="a", value=account("42"))])
        result = write("editAccountV1", key="a", typeId=10002, readerVersion=1, patch=dict(balance="43"))
        equal(result, dict(value=dict(typeId=10002, version=1, fields=dict(owner="Ada", balance="43")), dataVersion=2))
        equal(java("get a"), "Ada 43 EUR")
        updated = watch("events", **sub, generation=2, afterSequence=0, waitMs=4000)["events"][0]
        equal(updated["old"], dict(present=True, value=account("42")))
        equal(updated["new"], dict(present=True, value=account("43")))
        equal(read("get", key="a"), updated["new"])
        equal(write("put", key="a", value=account("9007199254740993"))["previous"], updated["new"])
        equal(java("remove a"), "Ada 9007199254740993 EUR")
        equal(read("get", key="a"), dict(present=False))

    print(json.dumps(dict(scenario="evolution", cache=name, protocol="v0", format="pof",
                          service=service, ms=(time.monotonic()-start)*1000, ok=True)), flush=True)
