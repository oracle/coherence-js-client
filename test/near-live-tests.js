/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { describe, it } = require('mocha')
const { run, recover, changes, lifecycle } = require('./near/live')

describe('Invalidating near cache with an independent writer', function () {
  this.timeout(20000)
  it('converges after clear and truncate with immediate insertion', () => changes('json', 'pof'))
  it('fences late writes across destroy, recreation, release and session close', () => lifecycle('json', 'pof'))
  it('bypasses until the replacement subscription ACK', () => recover('json', 'pof'))
  it('fences delayed single and bulk responses and observes server expiry', () => run('json', 'pof'))
})
