/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { crc32 } from 'node:zlib'
import { serializeKey } from '../../key-identity'
import { PofSerializer } from '../../pof'
import type { PofContext } from '../../pof-context'

const wire = new PofSerializer()
const decoration = 13
const reserved = -0x80000000

/** The association changes only the partition hint, never cache identity. */
export class Keys {
  constructor (private readonly codec: PofContext, private readonly association?: (key: unknown) => unknown) {}

  freeze (key: unknown) {
    return this.fromFrame(serializeKey(this.codec, key))
  }

  fromFrame (frame: Buffer) {
    // Never hand an association callback the caller's mutable key.
    const host = this.association?.(this.codec.deserialize(frame))
    return decorate(frame, host == null ? frame : serializeKey(this.codec, host))
  }
}

export function decorate (frame: Buffer, associated: Buffer) {
  const partition = ~crc32(associated) || 17
  if (partition === reserved) throw new RangeError('Reserved Extend partition decoration')
  const hint = wire.serializeRaw({ type: 'Integer', value: partition })
  hint[0] = decoration
  return { frame, routed: Buffer.concat([hint, frame]) }
}

export type Key = ReturnType<Keys['freeze']>

/** Strip at most one canonical packed Int32. Do not discard application bytes. */
export function canonical (input: Uint8Array): Buffer {
  const bytes = Buffer.from(input)
  let pos = 0
  if (bytes[0] === decoration) {
    pos++
    while (pos < 6 && (bytes[pos++] & 128)) { /* packed magnitude */ }
    const packed = Buffer.from(bytes.subarray(0, pos))
    packed[0] = 0x41
    const n = wire.deserializeRaw(packed)
    if (n.type !== 'Integer' || n.value === reserved || !packed.equals(wire.serializeRaw(n))) {
      throw new Error('Invalid Extend key decoration')
    }
  }
  if (bytes[pos] !== 21 || pos + 1 >= bytes.length) throw new Error('Invalid Extend key frame')
  return bytes.subarray(pos)
}
