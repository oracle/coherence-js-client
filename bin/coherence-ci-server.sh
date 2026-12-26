#!/usr/bin/env bash
# Copyright (c) 2026, Oracle and/or its affiliates.
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.

set -euo pipefail

image="phx.ocir.io/odx-stateservice/coherence-ce:${COHERENCE_VERSION:?Set COHERENCE_VERSION}"

pull_image() {
  local config attempt
  config=$(mktemp -d)
  for attempt in 1 2 3 4 5; do
    if docker --config "$config" pull "$image" > "$config/pull.log" 2>&1; then
      cat "$config/pull.log"
      rm -rf "$config"
      return
    fi
    cat "$config/pull.log" >&2
    # Retry transient registry errors, with jitter to separate concurrent pulls.
    if (( attempt == 5 )) || ! grep -Eiq 'rate limit|too many requests|(^|[^[:alnum:]])(429|50[0-4])([^[:alnum:]]|$)|timeout|timed out|connection reset|unexpected EOF' "$config/pull.log"; then
      break
    fi
    sleep "$((5 * attempt + RANDOM % 10))"
  done
  rm -rf "$config"
  printf 'Could not pull the required Coherence CE image anonymously: %s\n' "$image" >&2
  return 1
}

wait_for_server() {
  local container=$1 management_port=$2 grpc_port=${3:-} status
  for ((attempt = 0; attempt < 90; attempt++)); do
    if [[ $(docker inspect --format '{{.State.Running}}' "$container") != true ]]; then
      break
    fi
    # Hardened releases may require authentication on the management endpoint.
    if status=$(curl -sS --max-time 2 -o /dev/null -w '%{http_code}' \
      "http://127.0.0.1:$management_port/management/coherence/cluster" 2>/dev/null) &&
      [[ $status == 200 || $status == 401 ]]; then
      if [[ -z $grpc_port ]] || (: <"/dev/tcp/127.0.0.1/$grpc_port") 2>/dev/null; then
        printf 'Coherence CE image %s is ready in %s\n' "$image" "$container"
        return
      fi
    fi
    sleep 1
  done
  printf 'Coherence CE image %s failed to start in %s\n' "$image" "$container" >&2
  docker logs --tail 100 "$container" >&2
  return 1
}

start_discovery_cluster() {
  local cluster=$1 management_port=$2 grpc_port=$3
  # NameService advertises the loopback address and gRPC port used by the test client.
  docker run --pull never --detach --network host --name "$cluster" \
    -e "COHERENCE_CLUSTER=$cluster" \
    -e COHERENCE_LOCALHOST=127.0.0.1 \
    -e COHERENCE_WKA=127.0.0.1 \
    -e COHERENCE_MANAGEMENT=all \
    -e "COHERENCE_MANAGEMENT_HTTP_PORT=$management_port" \
    -e COHERENCE_GRPC_SERVER_ADDRESS=127.0.0.1 \
    -e "COHERENCE_GRPC_SERVER_PORT=$grpc_port" \
    -e "COHERENCE_EXTEND_PORT=$((grpc_port + 10000))" \
    -e "COHERENCE_CONCURRENT_EXTEND_PORT=$((grpc_port + 11000))" \
    -e "COHERENCE_HEALTH_HTTP_PORT=$((grpc_port + 12000))" \
    -e "COHERENCE_METRICS_HTTP_PORT=$((grpc_port + 13000))" \
    "$image"
  wait_for_server "$cluster" "$management_port" "$grpc_port"
}

case "${1:-}" in
  pull)
    pull_image
    ;;
  startup)
    pull_image
    docker run --pull never --detach --name coherence-ce --publish 127.0.0.1:30000:30000 \
      -e COHERENCE_CLUSTER=coherence-js-client-startup -e COHERENCE_MANAGEMENT=all "$image"
    wait_for_server coherence-ce 30000
    ;;
  discovery)
    pull_image
    start_discovery_cluster grpc-cluster1 30000 10000
    # Join the same discovery address with another cluster name and NameService port.
    start_discovery_cluster grpc-cluster2 30001 10001
    ;;
  *)
    echo "Usage: $0 {pull|startup|discovery}" >&2
    exit 1
    ;;
esac
