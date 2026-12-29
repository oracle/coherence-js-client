/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { event, type NamedMap } from '../lib'

export function listen (map: NamedMap<string, number>) {
  const options: event.MapListenerOptions = { priming: true, captureRejections: true }
  const listener = new event.MapListener<string, number>(options)
  listener.on(event.MapEventType.UPDATE, (change: event.MapEvent<string, number>) => {
    const priming: boolean = change.priming
    const synthetic: boolean = change.synthetic
    const expired: boolean | undefined = change.expired
    // @ts-expect-error v0 has no expiry flag
    const known: boolean = change.expired
    // @ts-expect-error metadata is read-only
    change.priming = false
    return { priming, synthetic, expired, known }
  })
  return map.addMapListener(listener, 'key')
}
