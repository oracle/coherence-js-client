/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import type { util } from '../util'

/** One session binding for service negotiation and application values. */
export class MessageCodec {
  private readonly nullValue: Buffer

  constructor (private readonly serializer: util.Serializer) {
    this.nullValue = serializer.serialize(null)
  }

  get format (): string { return this.serializer.format }

  encode (value: unknown): Buffer {
    if (value == null) throw new TypeError('Messages cannot contain null or undefined')
    const bytes = this.serializer.serialize(value)
    // JSON.stringify can produce null for non-finite numbers and custom toJSON methods.
    if (bytes.equals(this.nullValue)) throw new TypeError('Messages cannot encode as null')
    return bytes
  }

  decode<V> (bytes: Buffer): V {
    const value = this.serializer.deserialize(bytes)
    if (value == null) throw new Error('Invalid null message')
    return value
  }
}
