#!/usr/bin/env bash

#
# Copyright (c) 2023, Oracle and/or its affiliates.
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.
#

set -e

export COMPOSE_FILE=${COMPOSE_FILE:-etc/docker-compose-2-members.yaml}
mkdir -p "${PWD}"/etc/cert
chmod 777 "${PWD}"/etc/cert

export COHERENCE_VERSION=${COHERENCE_VERSION:-27.01-SNAPSHOT}
declare VERSION=${COHERENCE_VERSION}
declare TYPE=${COHERENCE_TYPE:=coherence-ce}
declare REGISTRY=${DOCKER_REGISTRY:=ghcr.io/oracle}
declare LABEL=clear

function run_secure() {
  LABEL=tls
  "${PWD}"/bin/keys.sh "${PWD}"/etc/cert
  cp "${PWD}"/etc/jvm-args-tls.txt "${PWD}"/etc/jvm-args.txt

  export COHERENCE_TLS_CERTS_PATH="${PWD}"/etc/cert/guardians-ca.crt
  export COHERENCE_TLS_CLIENT_CERT="${PWD}"/etc/cert/star-lord.crt
  export COHERENCE_TLS_CLIENT_KEY="${PWD}"/etc/cert/star-lord.pem

  run_tests
}

function run_clear() {
  cp "${PWD}"/etc/jvm-args-clear.txt "${PWD}"/etc/jvm-args.txt
  run_tests
}

function run_tests() {
  npm run compile
  npm run coh-up
  sleep 5
  timeout 3m npm exec mocha "${PWD}"/test/**.js --recursive --exit
}

function dump_logs() {
  node_version=$(node -v)
  DOCKER_REGISTRY="${REGISTRY}" COHERENCE_VERSION="${VERSION}" COHERENCE_TYPE="${TYPE}" docker compose logs --no-color > logs-"${1}"-test-"${VERSION}"-"${node_version}".txt
}

function cleanup() {
  dump_logs $LABEL
  npm run coh-down
  export -n COHERENCE_TLS_CERTS_PATH
  export -n COHERENCE_TLS_CLIENT_CERT
  export -n COHERENCE_TLS_CLIENT_KEY
  cp "${PWD}"/etc/jvm-args-clear.txt "${PWD}"/etc/jvm-args.txt
  rm -rf "${PWD}"/etc/cert
}

trap cleanup EXIT

while getopts "sc" OPTION; do
  case "${OPTION}" in
  s)
    run_secure
    ;;
  c)
    run_clear
    ;;
  ?)
    echo "Usage: $(basename "$0") [-s (run tests using TLS)] || [-c (run tests without TLS]]"
    exit 1
    ;;
  esac
done
