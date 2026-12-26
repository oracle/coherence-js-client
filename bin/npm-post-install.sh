#!/usr/bin/env bash

# Copyright (c) 2020, 2023, Oracle and/or its affiliates.
#
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.

set -e

declare -r ROOT="${PWD}"
declare -r GRPC_TOOLS_VERSION=1.13.1
GRPC_TOOLS_DIR=$(mktemp -d)
trap 'rm -rf -- "${GRPC_TOOLS_DIR}"' EXIT

function fetch_https() {
  curl --proto '=https' --proto-redir '=https' --retry 4 --retry-max-time 60 \
    --max-time 60 -fsSL "$1" -o "$2"
}

# Use the same upstream binaries as grpc-tools without its npm archive installer.
function download_grpc_tools() {
  local target=$1 checksum
  case "${target}" in
    darwin-arm64) checksum=1a8d221c68c11389f16805d8e84724596ecbd68ba178efb5438df0ffb06a0d4b ;;
    darwin-x64)   checksum=1a6d0ce976dffa494c26c40c32a8a9bdc60234c90424aed4cbd99db0baf06392 ;;
    linux-arm64)  checksum=3491d4001cb8b07109ed94da5d05d032ece21d3229ac46191027ccfd1dfc9b56 ;;
    linux-ia32)   checksum=671eb0fbf6391121af9d583bdc74f19aa76685bc4a2dd4ff7f3a8123f65558f6 ;;
    linux-x64)    checksum=179eb5ff3b18827b06ae015433932c75b1c18b023847b414d31dbb92ea5677a3 ;;
    win32-ia32)   checksum=71973de37188c0e2088dc6679b7f03b3f46201c72f4413de86e52abdd29bc202 ;;
    win32-x64)    checksum=9773ecbe1a701ba7a79b7bce2602129748cf0f741ee501f9853b3594478f3c43 ;;
    *) printf 'gRPC tools %s has no prebuilt archive for %s\n' "${GRPC_TOOLS_VERSION}" "${target}" >&2; return 1 ;;
  esac

  local archive="${GRPC_TOOLS_DIR}/grpc-tools.tar.gz"
  fetch_https "https://node-precompiled-binaries.grpc.io/grpc-tools/v${GRPC_TOOLS_VERSION}/${target}.tar.gz" "${archive}"
  node - "${archive}" "${checksum}" <<'JS'
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const [archive, expected] = process.argv.slice(2)
const actual = createHash('sha256').update(readFileSync(archive)).digest('hex')
if (actual !== expected) {
  throw new Error(`gRPC tools archive checksum mismatch: expected ${expected}, got ${actual}`)
}
JS
  tar -xzf "${archive}" -C "${GRPC_TOOLS_DIR}" --strip-components=1
}

# Grabs the Coherence proto files and the compiler's well-known imports.
function grab_proto_files() {
  declare -r BASE_URL="https://raw.githubusercontent.com/oracle/coherence/22.06.10/prj/coherence-grpc/src/main/proto/"
  declare -r PROTO_FILES=("messages.proto" "services.proto")
  declare -r PROTO_DIR="${ROOT}/etc/proto"
  declare -r WELL_KNOWN_URL="https://raw.githubusercontent.com/protocolbuffers/protobuf/v3.19.1/src/google/protobuf"
  declare -r WELL_KNOWN_DIR="${GRPC_TOOLS_DIR}/google/protobuf"

  if [[ ! -d "${PROTO_DIR}" ]]; then
    mkdir -p "${PROTO_DIR}"
  fi

  cd "${ROOT}"

  for i in "${PROTO_FILES[@]}"; do
    fetch_https "${BASE_URL}${i}" "${PROTO_DIR}/${i}"
  done
  mkdir -p "${WELL_KNOWN_DIR}"
  for i in empty.proto wrappers.proto; do
    fetch_https "${WELL_KNOWN_URL}/${i}" "${WELL_KNOWN_DIR}/${i}"
  done
}

# Generates and compiles the stubs generated from the installed proto files.
function gen_compile_proto_files() {
  declare -r PROTO_SRC_DIR="${ROOT}"/etc/proto
  declare -r PROTO_GEN_SRC_DIR="${ROOT}"/src/grpc
  declare -r PROTO_GEN_OUT_DIR="${ROOT}"/lib/grpc
  local platform=$1 extension=''
  if [[ "${platform}" == win32-* ]]; then
    extension='.exe'
  fi

  rm -rf "${PROTO_GEN_SRC_DIR}" "${PROTO_GEN_OUT_DIR}"
  mkdir -p "${PROTO_GEN_SRC_DIR}" "${PROTO_GEN_OUT_DIR}"

  "${GRPC_TOOLS_DIR}/protoc${extension}" \
    --plugin="protoc-gen-grpc=${GRPC_TOOLS_DIR}/grpc_node_plugin${extension}" \
    --plugin=protoc-gen-ts=node_modules/.bin/protoc-gen-ts \
    --ts_out=grpc_js:"${PROTO_GEN_SRC_DIR}" \
    --js_out=import_style=commonjs:"${PROTO_GEN_OUT_DIR}" \
    --grpc_out=grpc_js:"${PROTO_GEN_OUT_DIR}" \
    -I "${PROTO_SRC_DIR}" \
    -I "${GRPC_TOOLS_DIR}" \
    "${PROTO_SRC_DIR}"/*.proto
  cp "${PROTO_GEN_SRC_DIR}"/*.d.ts "${PROTO_GEN_OUT_DIR}/"
}

function main() {
  local target
  target=$(node -p 'process.platform + "-" + process.arch')
  download_grpc_tools "${target}"
  cp "${ROOT}"/etc/jvm-args-clear.txt "${ROOT}"/etc/jvm-args.txt
  grab_proto_files
  gen_compile_proto_files "${target}"
}

main
