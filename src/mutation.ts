/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { CallOptions, ClientOptions, ServiceError } from '@grpc/grpc-js'

const attempts = new WeakMap<CallOptions, { sent: boolean }>()
export function mutationAttempt (options: CallOptions): { sent: boolean } {
  let attempt = attempts.get(options)
  if (!attempt) { attempt = { sent: false }; attempts.set(options, attempt) }
  return attempt
}

/** A mutation may have taken effect. Inspect cause; never automatically replay. */
export class UncertainMutationError extends Error {
  constructor (cause: unknown, transport = 'Extend') {
    const detail = transport === 'gRPC' && cause instanceof Error ? ': ' + cause.message : ''
    super(transport + ' mutation outcome is unknown' + detail, { cause })
    this.name = 'UncertainMutationError'
  }

  /** Preserve gRPC status inspection without discarding the original error. */
  get code (): number | undefined { return (this.cause as Partial<ServiceError> | undefined)?.code }
}

const legacyFailures = new WeakSet<object>()
export function mutationFailure (error: unknown): unknown {
  return error instanceof Error && legacyFailures.has(error) ? new UncertainMutationError(error, 'gRPC') : error
}

export const cacheMutations = new Set([
  'Clear', 'Truncate', 'Destroy', 'Index', 'Put', 'PutAll', 'PutIfAbsent',
  'Remove', 'RemoveMapping', 'Replace', 'ReplaceMapping', 'Invoke'
])

/** @internal grpc-js has no public outbound-payload/trailer hook. Successful
 * serialization is the conservative handoff boundary, not proof of delivery.
 * Preserve call interceptors and the configured readiness/retry policy. */
export const legacyMutation: NonNullable<ClientOptions['callInvocationTransformer']> = call => {
  const name = call.methodDefinition.path.split('/').pop()!
  const method = name[0].toUpperCase() + name.slice(1)
  const mutates = cacheMutations.has(method) || ['AddIndex', 'RemoveIndex', 'InvokeAll'].includes(method)
  if (!mutates) return call
  let handed = false
  const serialize = call.methodDefinition.requestSerialize
  call.methodDefinition = { ...call.methodDefinition, requestSerialize (value) {
    const bytes = serialize(value)
    handed = Number(call.callOptions.deadline ?? Infinity) > Date.now()
    if (handed) mutationAttempt(call.callOptions).sent = true
    return bytes
  } }
  if (call.callback) {
    const done = call.callback
    call.callback = (error, value) => {
      if (error && handed) legacyFailures.add(error)
      done(mutationFailure(error) as ServiceError | null, value)
    }
  } else {
    call.call.prependListener('error', (error: Error) => { if (handed) legacyFailures.add(error) })
  }
  return call
}
