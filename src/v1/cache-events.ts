/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { EventEmitter } from 'node:events'
import * as wire from '../grpc/messages_pb'
import type { Session } from '../session'
import { CacheChannel, cacheNS, complete } from './cache-channel'
import { pack, type Reply, unpack } from './protocol'
import { RequestError } from './transport'

interface Change {
  id: number
  key: Buffer
  oldValue: Buffer
  newValue: Buffer
  transformationState: keyof typeof wire.MapEventResponse.TransformationState
  filterIds: string[]
  synthetic: boolean
  priming: boolean
  expired: boolean
  versionUpdate: boolean
}

/** Adapt unsolicited cache messages to the existing generation and ACK machinery.
 * A dedicated listener channel can be cancelled and restored independently of reads. */
export class CacheEvents extends EventEmitter {
  private channel?: CacheChannel
  private retired = false

  constructor (private readonly session: Session, private readonly name: string, private readonly format: string) {
    super()
  }

  cancel (): void {
    if (this.retired) return
    this.retired = true
    this.channel?.close()
    this.emit('close')
  }

  write (request: wire.MapListenerRequest, done: (error?: Error) => void): void {
    const uid = request.getUid()
    this.change(request).then(() => {
      if (this.retired) return
      const ack = new wire.MapListenerResponse()
      if (request.getSubscribe()) ack.setSubscribed(new wire.MapListenerSubscribedResponse().setUid(uid))
      else ack.setUnsubscribed(new wire.MapListenerUnsubscribedResponse().setUid(uid))
      this.emit('data', ack)
      done()
    }, error => {
      if (this.retired) return
      if (error instanceof RequestError) {
        const rejected = new wire.MapListenerErrorResponse().setUid(uid).setMessage(error.message)
        this.emit('data', new wire.MapListenerResponse().setError(rejected))
        done()
      } else done(error)
    })
  }

  private async change (request: wire.MapListenerRequest): Promise<void> {
    const options = this.session.callOptions()
    if (request.getType() === wire.MapListenerRequest.RequestType.INIT) {
      const channel = new CacheChannel(this.session, this.name, this.format, options, undefined,
        reply => this.receive(reply), error => {
          if (!this.retired) this.emit('error', error)
        })
      this.channel = channel
      return channel.ensured(Number(options.deadline ?? Infinity))
    }
    if (!this.channel || this.retired) throw new Error('Inactive CacheService listener')
    const keyOrFilter = request.getType() === wire.MapListenerRequest.RequestType.KEY
      ? { key: request.getKey_asU8() } : { filter: request.getFilter_asU8() }
    const message = pack(cacheNS + 'MapListenerRequest', {
      subscribe: request.getSubscribe(), keyOrFilter, filterId: request.getFilterid(),
      lite: request.getLite(), priming: request.getPriming(), trigger: request.getTrigger_asU8()
    })
    complete(await this.channel.execute('MapListener', message, options))
  }

  private receive (reply: Reply): void {
    if (this.retired) return
    const response = new wire.MapListenerResponse()
    switch (reply.type) {
      case 'Destroyed':
        response.setDestroyed(new wire.CacheDestroyedResponse().setCache(this.name))
        break
      case 'Truncated':
        response.setTruncated(new wire.CacheTruncatedResponse().setCache(this.name))
        break
      case 'MapEvent': {
        const data = unpack<Change>(cacheNS + 'MapEventMessage', reply.message)
        // Some proxies follow Truncated with an empty MapEventMessage.
        // It is a lifecycle marker, not a change to an entry.
        if (reply.message?.value.length === 0 || data.versionUpdate) return
        const state = wire.MapEventResponse.TransformationState[data.transformationState]
        const ids = data.filterIds.map(Number)
        if (typeof state !== 'number' || !ids.every(Number.isSafeInteger)) throw new Error('Invalid CacheService event')
        const change = new wire.MapEventResponse().setId(data.id).setKey(data.key)
          .setNewvalue(data.newValue).setOldvalue(data.oldValue).setFilteridsList(ids)
          .setTransformationstate(state).setPriming(data.priming).setSynthetic(data.synthetic)
        response.setEvent(Object.assign(change, { expired: data.expired }))
        break
      }
      default:
        throw new Error('Unexpected CacheService event ' + reply.type)
    }
    this.emit('data', response)
  }
}
