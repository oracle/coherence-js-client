/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { describe, it } = require('mocha')
const { run, concurrent } = require('./view/scenarios')
const { recover, lifecycle } = require('./view/recovery')

describe('Filtered values view bootstrap', function () {
  this.timeout(30000)
  it('repairs changes before both ACKs, during the snapshot and during recheck', () =>
    run('json', 'pof', concurrent))
  it('reloads after three interrupted event streams and a truncate', () =>
    run('json', 'pof', recover))
  it('isolates equal views across close, destroy, recreation and session close', () =>
    lifecycle('json', 'pof'))
})
