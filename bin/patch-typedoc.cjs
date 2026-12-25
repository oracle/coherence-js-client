/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { readFileSync, writeFileSync } = require('node:fs')
const { dirname, join } = require('node:path')

// TypeDoc 0.28.20 calls matchOne directly. Minimatch 11 exposes partial
// matching through match instead. Remove this patch when TypeDoc adopts it.
const file = join(dirname(require.resolve('typedoc')), 'node-utils.js')
const source = readFileSync(file, 'utf8')
const oldCall = `return mini.set.some((row) => mini.matchOne(
        childPath,
        row,
        /* partial */
        true
      ));`
const newCall = "return mini.match(childPath.join('/'), true);"

if (!source.includes(newCall)) {
  if (!source.includes(oldCall)) {
    throw new Error('TypeDoc has changed. Review the minimatch compatibility patch.')
  }
  writeFileSync(file, source.replace(oldCall, newCall))
}
