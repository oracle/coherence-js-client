/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { isUtf8 } from 'node:buffer'
import type { util } from './util'

/** @internal Bound aggregate frames and retain original tokens for key validation. */
export interface JsonResultNode {
  start: number
  end: number
  fields?: Map<string, JsonResultNode>
  items?: JsonResultNode[]
}

export class JsonResultTree {
  readonly root: JsonResultNode
  private readonly text: string
  private offset = 0
  private remaining = 65536

  constructor (bytes: Uint8Array, private readonly serializer: util.Serializer) {
    if (bytes.length > 16 * 1024 * 1024) throw new RangeError('JSON result byte limit exceeded')
    if (bytes[0] !== 21 || !isUtf8(bytes)) throw new TypeError('Invalid JSON result frame')
    this.text = Buffer.from(bytes).toString('utf8', 1)
    // Check JSON grammar without invoking application handlers. The scanner
    // below retains each original substring, including numeric spellings.
    JSON.parse(this.text)
    this.root = this.read(0)
  }

  token (node: JsonResultNode): string {
    return this.text.slice(node.start, node.end)
  }

  frame (node: JsonResultNode): Buffer {
    return Buffer.from('\x15' + this.token(node))
  }

  decodeAggregate (node: JsonResultNode): any {
    const bytes = this.frame(node)
    return this.serializer.deserializeAggregate
      ? this.serializer.deserializeAggregate(bytes) : this.serializer.deserialize(bytes)
  }

  private space (): void {
    while (/\s/.test(this.text[this.offset] ?? '') && this.offset < this.text.length) this.offset++
  }

  private string (): string {
    const start = this.offset++
    while (this.text[this.offset] !== '"') {
      if (this.text[this.offset] === '\\') this.offset++
      this.offset++
    }
    return JSON.parse(this.text.slice(start, ++this.offset))
  }

  private object (depth: number): Map<string, JsonResultNode> {
    const fields = new Map<string, JsonResultNode>()
    this.offset++
    this.space()
    while (this.text[this.offset] !== '}') {
      const name = this.string()
      if (fields.has(name)) throw new TypeError('Duplicate JSON result field')
      this.space()
      this.offset++ // colon; grammar was already checked
      fields.set(name, this.read(depth + 1))
      this.space()
      if (this.text[this.offset] !== ',') break
      this.offset++
      this.space()
    }
    this.offset++
    return fields
  }

  private array (depth: number): JsonResultNode[] {
    const items: JsonResultNode[] = []
    this.offset++
    this.space()
    while (this.text[this.offset] !== ']') {
      items.push(this.read(depth + 1))
      this.space()
      if (this.text[this.offset] !== ',') break
      this.offset++
    }
    this.offset++
    return items
  }

  private read (depth: number): JsonResultNode {
    if (depth > 64 || --this.remaining < 0) throw new RangeError('JSON result nesting or item limit exceeded')
    this.space()
    const node: JsonResultNode = { start: this.offset, end: 0 }
    const first = this.text[this.offset]
    if (first === '{') node.fields = this.object(depth)
    else if (first === '[') node.items = this.array(depth)
    else if (first === '"') this.string()
    else while (this.offset < this.text.length && !/[\s,}\]]/.test(this.text[this.offset])) this.offset++
    node.end = this.offset
    return node
  }
}
