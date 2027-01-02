/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { MapEventResponse, type MapListenerRequest } from './grpc/messages_pb'
import { ListenerStream, type ListenerClient } from './listener-stream'

/** One full, detached key refresh on a private stream. Ordinary registrations
 * must never acquire the server's persistent priming flag. @internal */
export async function primeListener (client: ListenerClient, readyTimeout: number, timeout: number,
                                     init: MapListenerRequest, request: MapListenerRequest,
                                     active: Set<ListenerStream>): Promise<MapEventResponse> {
  const sample = Promise.withResolvers<MapEventResponse>()
  // A rejected ACK can arrive before the caller starts waiting for the event.
  sample.promise.catch(() => {})
  let received = false
  const stream = ListenerStream.open(client, readyTimeout, timeout, init, response => {
    const change = response.getEvent()
    if (change?.getPriming()) {
      if (received || change.getId() !== 2 || !change.getSynthetic() ||
          change.getTransformationstate() === MapEventResponse.TransformationState.TRANSFORMED ||
          !Buffer.from(change.getKey_asU8()).equals(Buffer.from(request.getKey_asU8()))) {
        stream.fail(new Error('Invalid targeted priming event'))
        return
      }
      received = true
      const copy = MapEventResponse.deserializeBinary(change.serializeBinary())
      // v1 exposes expiry separately from the legacy protobuf envelope.
      Object.assign(copy, { expired: (change as MapEventResponse & { expired?: boolean }).expired })
      sample.resolve(copy)
    } else if (response.hasDestroyed() || response.hasTruncated()) {
      stream.fail(new Error('Cache changed during targeted priming'))
    } else if (!change) {
      stream.acknowledge(response)
    }
  }, async stream => {
    await stream.send(request)
    await sample.promise
  }, error => sample.reject(error))
  active.add(stream)
  // The request ACK alone does not complete a refresh. Bound the event wait too.
  const timer = Number.isFinite(timeout)
    ? setTimeout(() => stream.fail(new Error('Targeted priming timed out')), timeout)
    : undefined
  try {
    await stream.ready
    stream.check()
    return await sample.promise
  } finally {
    clearTimeout(timer)
    active.delete(stream)
    stream.fail(new Error('Targeted priming completed'))
  }
}
