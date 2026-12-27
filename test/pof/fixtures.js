/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { PofSerializer } = require('../../lib/pof')

// Java-generated output from oracle/coherence-py-client. See README.md for the pins.
module.exports = function fixtures (suite, digest) {
  const data = readFileSync(join(__dirname, suite + 'Fixtures.hex'))
  assert.equal(createHash('sha256').update(data).digest('hex'), digest)
  return Object.fromEntries(data.toString().trim().split('\n').map(line => {
    const [name, hex] = line.split(' ')
    return [name, Buffer.from(hex, 'hex')]
  }))
}

module.exports.checkFrames = function (frames, actual) {
  assert.deepEqual(new Set(Object.keys(actual)), new Set(Object.keys(frames)))
  const codec = new PofSerializer()
  for (const [name, bytes] of Object.entries(actual)) {
    assert.deepEqual(Buffer.from(bytes), frames[name], name)
    assert.deepEqual(codec.serialize(codec.deserialize(bytes)), frames[name], name)
  }
}
