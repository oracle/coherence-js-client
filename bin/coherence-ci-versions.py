# Copyright (c) 2026, Oracle and/or its affiliates.
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.

"""Select the latest stable Coherence CE version in each CI release line."""

import json
import re
import sys
from xml.etree import ElementTree

IMAGE_REPOSITORY = "phx.ocir.io/odx-stateservice/coherence-ce-ci"
RELEASE_LINES = (
    (r"14\.1\.1-0-(\d+)", False),
    (r"15\.1\.1-0-(\d+)", True),
    (r"14\.1\.2-0-(\d+)", True),
    (r"26\.1\.0-0-(\d+)", True),
    (r"26\.10(?:\.(\d+))?", True),
)


def releases(metadata):
    versions = [version.text for version in metadata.findall("./versioning/versions/version")]
    core = []
    grpc = []
    for pattern, has_grpc in RELEASE_LINES:
        matches = [match for version in versions if version and (match := re.fullmatch(pattern, version))]
        if not matches:
            raise SystemExit(f"No stable Coherence CE release matches {pattern}")

        # The unpatched YY.MM version precedes every numbered patch.
        latest = max(matches, key=lambda match: int(match[1]) if match[1] is not None else -1)
        (grpc if has_grpc else core).append(latest[0])

    return {"core": core[0], "grpc": grpc + ["27.01-SNAPSHOT"]}


if __name__ == "__main__":
    selected = releases(ElementTree.parse(sys.stdin))
    print(f"core={selected['core']}")
    print(f"grpc={json.dumps(selected['grpc'], separators=(',', ':'))}")
    for version in [selected["core"], *selected["grpc"]]:
        print(f"{IMAGE_REPOSITORY}:{version}", file=sys.stderr)
