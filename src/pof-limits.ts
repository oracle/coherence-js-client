/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

export interface PofLimits {
  maxBytes: number
  maxElements: number
  maxDepth: number
}

export const defaultPofLimits: Readonly<PofLimits> = Object.freeze({ maxBytes: 4 * 1024 * 1024, maxElements: 100000, maxDepth: 64 })

// PofBufferReader reserves Integer.MAX_VALUE as the end-of-properties marker.
export const maxPropertyIndex = 0x7ffffffe
