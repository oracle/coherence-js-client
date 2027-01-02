#!/usr/bin/env bash
# Copyright (c) 2027, Oracle and/or its affiliates.
# Licensed under the Universal Permissive License v 1.0 as shown at
# https://oss.oracle.com/licenses/upl.

set -euo pipefail

# Run after compilation. Install as a consumer with no parent project or workspace.
unset NODE_PATH NODE_OPTIONS
root=$(pwd -P)
app=$(mktemp -d "${TMPDIR:-/tmp}/js-installed.XXXXXXXX")
trap 'rm -rf -- "$app"' EXIT
app=$(cd "$app" && pwd -P)
[[ "$app/" != "$root/"* ]]

major=$(node -p 'process.versions.node.split(".")[0]')
types=node_modules/@types
if [[ "$major" != 22 ]]; then
  types="node_modules/@types-node$major"
fi
version=$(node -p "require('./$types/node/package.json').version")
compiler=$(node -p "require('./node_modules/typescript/package.json').version")

npm pack --ignore-scripts --json --pack-destination "$app" > "$app/pack.json"
# Record the build outputs here. The installed application needs no checkout paths.
node -e '
  const { readFileSync } = require("node:fs")
  const { createHash } = require("node:crypto")
  const [pack] = JSON.parse(readFileSync(0, "utf8"))
  const files = pack.files.map(({ path }) => [path, createHash("sha256").update(readFileSync(path)).digest("hex")])
  process.stdout.write(JSON.stringify(files))
' < "$app/pack.json" > "$app/files.json"
mvn -B -ntp -f test/consumer/pom.xml org.apache.maven.plugins:maven-dependency-plugin:3.8.1:build-classpath \
  -Dmdep.outputFile="$app/classpath"
mkdir "$app/fixtures"
cp test/extend/java/*.{java,xml} test/consumer/{ConsumerPeer.java,ce26.10.sha256} "$app/fixtures/"
cp test/consumer/{client,run,qualified-pages}.cjs test/extend/{ports,relay}.cjs "$app/"
sed "s|from '../../lib'|from '@oracle/coherence'|" test/extend/types.ts > "$app/types.ts"
cd "$app"
printf '%s\n' '{"name":"installed-consumer","private":true,"version":"1.0.0"}' > package.json
npm install --ignore-scripts --no-audit --no-fund --save-exact ./oracle-coherence-*.tgz \
  "typescript@$compiler" "@types/node@$version"
npm ls --all
echo "Checking installed declarations on $(node -v) with TypeScript $compiler and @types/node $version"
node --no-global-search-paths node_modules/typescript/bin/tsc --noEmit --strict --module node16 \
  --target es2022 --lib es2022 --types node types.ts
node --no-global-search-paths run.cjs
