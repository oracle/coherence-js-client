#!/usr/bin/env bash

# Copyright (c) 2020, 2023, Oracle and/or its affiliates.
#
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.

set -e

declare VERSION=${COHERENCE_VERSION:=27.01-SNAPSHOT}
declare TYPE=${COHERENCE_TYPE:=coherence-ce}
declare REGISTRY=${DOCKER_REGISTRY:=ghcr.io/oracle}
declare BUILD_SNAPSHOT=false

if [[ "${REGISTRY}/${TYPE}" == ghcr.io/oracle/coherence-ce && "${VERSION}" == *-SNAPSHOT ]]; then
  BUILD_SNAPSHOT=true
  REGISTRY=localhost
fi

echo ${VERSION}
echo ${TYPE}

function coh_up() {
  if ${BUILD_SNAPSHOT}; then
    # Match the host ownership of the mounted TLS private key.
    docker build --no-cache --build-arg "COHERENCE_VERSION=${VERSION}" \
      --build-arg "COHERENCE_UID=$(id -u)" --build-arg "COHERENCE_GID=$(id -g)" \
      --tag "${REGISTRY}/${TYPE}:${VERSION}" etc/snapshot
  fi
  echo "Starting test containers ..."
  DOCKER_REGISTRY="${REGISTRY}" COHERENCE_VERSION="${VERSION}" COHERENCE_TYPE="${TYPE}" docker compose --parallel 1 -f etc/docker-compose-2-members.yaml up --force-recreate --renew-anon-volumes -d
  SECONDS=0
  echo "Waiting for Coherence to be healthy (within 60s) ..."
  while [ ${SECONDS} -le 60 ]; do
    READY=$(curl -o /dev/null -s -w "%{http_code}" "http://127.0.0.1:6676/ready") || true
    if [ "${READY}" -eq "200" ]; then
      sleep 5
      echo "Coherence is ready!"
      return
    fi
  done
  node_version=$(node -v)
  filename="logs-startup-${VERSION}-${node_version}.txt"
  DOCKER_REGISTRY="${REGISTRY}" COHERENCE_VERSION="${VERSION}" COHERENCE_TYPE="${TYPE}" docker compose --parallel 1 -f etc/docker-compose-2-members.yaml logs --no-color > "${filename}"
  echo "Coherence failed to become healthy.  See ${filename} for details."
  cat "${filename}"
  coh_down
  exit 1
}

function coh_down() {
  DOCKER_REGISTRY="${REGISTRY}" COHERENCE_VERSION="${VERSION}" COHERENCE_TYPE="${TYPE}" docker compose -f etc/docker-compose-2-members.yaml down -v
}

while getopts "ud" OPTION; do
  case "${OPTION}" in
  u)
    coh_up
    ;;
  d)
    coh_down
    ;;
  ?)
    echo "Usage: $(basename "$0") [-u] [-d]"
    exit 1
    ;;
  esac
done
