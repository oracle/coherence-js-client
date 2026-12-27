/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

class Item {
  constructor (score, version) {
    this.score = score
    this.version = version
  }
}
const itemType = {
  ctor: Item, typeId: 10005, version: 0, versionable: true,
  properties: [
    { index: 0, name: 'score', type: 'Integer' },
    { index: 1, name: 'version', type: 'Integer' }
  ]
}

module.exports = { Item, itemType }
