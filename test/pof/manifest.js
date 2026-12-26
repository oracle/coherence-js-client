/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')

module.exports = function readManifest (bytes) {
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    'dfff94c06b9dc453cb5e7ffbdc80435aeb95841a749d1aa83bb58c6ebdda3c19')
  const manifest = JSON.parse(bytes.toString('utf8'))
  assert.equal(manifest.revision, '1.1.0')
  assert.equal(manifest.formatVersion, 1)
  return manifest
}
