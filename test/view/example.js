/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { randomUUID } = require('node:crypto')
const { Session, Filters, Extractors } = require('../../lib')

async function main () {
  const session = new Session()
  const scores = session.getCache('pof-scores-' + randomUUID())
  try {
    await scores.setAll(new Map([['Ada', 42], ['Lin', 8]]))
    const view = await scores.view(Filters.greater(Extractors.identity(), 10))
    try {
      view.on('reset', metrics => console.log('Reloading', metrics.lastCause))
      console.log(view.size, view.get('Ada'), view.has('Lin')) // 1 42 false
      for await (const [player, score] of view) console.log(player, score)
    } finally {
      await view.close()
    }
    await scores.destroy()
  } finally {
    await session.close()
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
