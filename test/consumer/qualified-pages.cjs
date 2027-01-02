/* Copyright (c) 2027 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl. */

// Optional installed comparison on these exact already-qualified development
// publications. Reading the handoff never changes retained server verification.
// No threshold/version-label inference and no registry publication.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync, realpathSync } = require('node:fs')
const { isAbsolute } = require('node:path')
const allowed = new Map([
  ['6d7cdfaaea13be6fef4e5b163765e933de4e5a91482f9c98c013b4fc8cdd6a79',
    ['ce10','26.10.1-20270102.023226-82','6f9e16f51fb78ae903c24ead983cc3f47a345660']],
  ['b0c34a7fd1eae393b04d5fcf223af58d26ab545495750577086aa11e77b88fb3',
    ['ce26','26.1.0-0-1-20270102.034757-77','fa5263a364d6d6d5d243ccb8c81d95b36926c958']],
  ['5a7bf08cfe2fc64babee3d64767b7a82ce818fd3649cba43ea4e430dad910888',
    ['cem','27.01-20270102.042541-104','a0a8074bbc24eb62ed9ebeab2b8152103498db82']]
])
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
module.exports = path => {
  assert.ok(isAbsolute(path))
  const bytes=readFileSync(path), pin=allowed.get(sha(bytes))
  assert.ok(pin,'Unqualified numbered-page publication')
  const handoff=JSON.parse(bytes)
  assert.deepEqual([handoff.lane,handoff.version,handoff.sourceCommit],pin)
  assert.equal(handoff.status,'QUALIFIED')
  assert.equal(handoff.classpath.length,57)
  assert.equal(new Set(handoff.classpath.map(p=>p.path)).size,57)
  for(const ref of handoff.classpath) {
    assert.ok(isAbsolute(ref.path)); assert.equal(realpathSync(ref.path),ref.path)
    assert.equal(sha(readFileSync(ref.path)),ref.sha256)
  }
  console.log('Qualified numbered-page comparison', handoff.version, handoff.sourceCommit, sha(bytes))
  return handoff.classpath
}
