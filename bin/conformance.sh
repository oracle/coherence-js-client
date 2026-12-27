#!/usr/bin/env bash
# Copyright (c) 2026, Oracle and/or its affiliates.
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.

# Use precisely the libraries pulled for the container tests. Add the test
# mappings only to the isolated S2 JVMs, never to the production image.
set -euo pipefail
repo=${1:?Supply the pinned oracle/coherence checkout}
fixtures="$repo/prj/test/functional/grpc-client-tck/fixtures"
image="phx.ocir.io/odx-stateservice/coherence-ce:${COHERENCE_VERSION:?Set COHERENCE_VERSION}"
export CE_FIXTURE_REVISION
CE_FIXTURE_REVISION=$(git -C "$repo" rev-parse HEAD)
export CE_IMAGE_DIGEST
CE_IMAGE_DIGEST=$(docker image inspect --format '{{index .RepoDigests 0}}' "$image")
tmp=$(mktemp -d)
container=
cleanup() {
  if [[ -n "$container" ]]; then docker rm "$container" >&2; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

node test/pof/verify.js < "$fixtures/pof/manifest.json" > "$tmp/frames.json"
container=$(docker create --pull never "$image")
docker cp "$container:/app/libs" "$tmp/libs"
printf '%s\n' "$tmp"/libs/*.jar | paste -sd: - > "$tmp/cp.txt"
python3 -B test/conformance/matrix.py "$fixtures" "$tmp/cp.txt"
