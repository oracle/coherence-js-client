/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { randomUUID } from 'node:crypto'
import { Session, Filters, Extractors } from '../../lib/index.js'
import type { ContinuousQueryCache } from '../../lib/index.js'

async function report (view: ContinuousQueryCache<string, number>): Promise<void> {
  await view.whenReady()
  for await (const [player, score] of view.entries()) {
    console.log(player, score)
  }
  console.log(view.metrics)
}

async function main (): Promise<void> {
  const session = new Session()
  const scores = session.getMap<string, number>('pof-scores-' + randomUUID())
  try {
    await scores.set('Ada', 42)
    const view = await scores.view(Filters.greater(Extractors.identity(), 10), {
      maxEntries: 1000, maxDirtyKeys: 256, signal: AbortSignal.timeout(30000)
    })
    try {
      view.on('state', metrics => console.log(metrics.state))
      await report(view)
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
