/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { describe, it } = require('mocha')
const { run, recover } = require('../near/live')

describe('Invalidating near cache over gRPC v0', function () {
  this.timeout(20000)
  for (const format of ['json', 'pof']) {
    for (const storage of ['pof', 'java']) {
      it(format + ' re-acknowledgement on ' + storage + ' storage', () => recover(format, storage))
      it(format + ' reads on ' + storage + ' storage', () => run(format, storage))
    }
  }
})
