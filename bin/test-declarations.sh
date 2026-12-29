#!/usr/bin/env bash
# Copyright (c) 2026, Oracle and/or its affiliates.
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.

set -euo pipefail

# Build with the locked Node 22 typings, then check the emitted declarations
# against the consumer's typings. Each alias provides a separate type root.
major=$(node -p 'process.versions.node.split(".")[0]')
types=node_modules/@types
if [[ "$major" != 22 ]]; then
  types="node_modules/@types-node$major"
fi
version=$(node -p "require('./$types/node/package.json').version")
echo "Checking declarations on $(node -v) with @types/node $version"
node_modules/.bin/tsc -p test --lib es2022 --typeRoots "$types"
