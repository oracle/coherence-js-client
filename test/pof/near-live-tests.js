/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { describe, it } = require('mocha')
const { readFileSync } = require('node:fs')
const { events } = require('./manifest')(readFileSync(process.env.S1_MANIFEST)).view
const { run, recover, changes, lifecycle, siblings } = require('../near/live')

describe('Invalidating near cache over gRPC v0', function () {
  this.timeout(20000)
  for (const storage of ['pof', 'java']) {
    it('invalidates across session formats on ' + storage + ' storage', () => siblings(storage))
  }
  for (const format of ['json', 'pof']) {
    for (const storage of ['pof', 'java']) {
      it(format + ' re-acknowledgement on ' + storage + ' storage', () => recover(format, storage))
      it(format + ' S3 events on ' + storage + ' storage', () => changes(format, storage, events))
      it(format + ' lifecycle on ' + storage + ' storage', () => lifecycle(format, storage))
      it(format + ' reads on ' + storage + ' storage', () => run(format, storage))
    }
  }
})
