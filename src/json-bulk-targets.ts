/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
import type { util } from './util'

const invalid = () => new TypeError('Invalid or changed JSON bulk target')
const field = (node: unknown, key: string) => node == null ? undefined : Object.getOwnPropertyDescriptor(node, key)?.value
const alias = (node: unknown) => {
  const name = field(node, '@class')
  return typeof name === 'string' ? name.replace(/^util\./, '') : undefined
}

// Visit processor positions only. A stored value may itself look like a processor.
// Inspect data properties without evaluating application getters or toJSON.
function visit (root: unknown, bulk: (path: string, rows: unknown[], versioned: boolean) => void,
                path = '', visited?: Map<string, unknown>): void {
  let remaining = 100000
  function walk (node: unknown, path: string, depth: number): void {
    if (--remaining < 0 || depth >= 64) throw new RangeError('JSON control limit exceeded')
    const type = alias(node)
    if (type) visited?.set(path, node)
    switch (type) {
      case 'processor.ConditionalProcessor':
      case 'processor.PriorityProcessor':
        walk(field(node, 'processor'), path + '/processor', depth + 1)
        break
      case 'processor.CompositeProcessor': {
        const list = field(node, 'processors')
        if (!Array.isArray(list)) return
        for (let i = 0; i < list.length; i++) walk(field(list, String(i)), path + '/' + i, depth + 1)
        break
      }
      case 'processor.ConditionalPutAll':
      case 'processor.VersionedPutAll': {
        const rows = field(field(node, 'entries'), 'entries')
        if (!Array.isArray(rows)) return // The final control validator rejects malformed holders.
        if (rows.length > remaining) throw new RangeError('JSON control limit exceeded')
        remaining -= rows.length
        bulk(path, rows, type === 'processor.VersionedPutAll')
      }
    }
  }
  walk(root, path, 0)
}

/** @internal Bind embedded writes to the ordered keys at request admission. */
export class JsonBulkTargets {
  private readonly targets = new Map<string, string[]>()
  private readonly visited = new Map<string, unknown>()
  private readonly parents = new WeakMap<object, { path: string, list: boolean }>()
  private root = true

  constructor (private readonly serializer: util.JSONSerializer, control: unknown) {
    // An earlier composite child's value encoder can change a later child's targets.
    visit(control, this.capture, '', this.visited)
  }

  private readonly capture = (path: string, rows: unknown[], versioned: boolean) => {
    if (this.targets.has(path)) return
    const keys = new Set<string>()
    for (const row of rows) {
      const key = field(row, 'key')
      if (key == null) throw versioned ? new TypeError('Invalid JSON versioned-write map, missing JSON bulk target') : invalid()
      const token = this.serializer.serializeKey(key).toString('utf8', 1)
      if (keys.has(token)) throw new TypeError('Duplicate JSON wire key')
      keys.add(token)
    }
    this.targets.set(path, [...keys])
  }

  // JSON.stringify invokes toJSON before the replacer. A custom processor can
  // expose a known control here for the first time, including inside a wrapper.
  observe (holder: object, name: string, value: unknown): void {
    const parent = this.parents.get(holder)
    if (!this.root && !parent) return
    this.root = false
    if (!value || typeof value !== 'object') return
    if (parent && !parent.list && name === 'processors' && Array.isArray(value)) {
      this.parents.set(value, { path: parent.path, list: true })
      return
    }
    if (parent && !parent.list && name !== 'processor') return
    const path = parent ? parent.path + '/' + name : ''
    if (this.visited.get(path) !== value) visit(value, this.capture, path, this.visited)
    const type = alias(value)
    if (type === 'processor.CompositeProcessor' || type === 'processor.PriorityProcessor' ||
        type === 'processor.ConditionalProcessor') {
      this.parents.set(value, { path, list: false })
    }
  }

  verify (bytes: Buffer, count: number): void {
    if (count !== this.targets.size) throw invalid()
    if (!count) return
    // Preserve the original digits even when two bare Longs round to one JS number.
    const json = JSON as JSON & { rawJSON (text: string): unknown }
    const encoded = JSON.parse(bytes.toString('utf8', 1), (_, value, context?: { source?: string }) =>
      typeof value === 'number' ? json.rawJSON(context!.source!) : value)
    visit(encoded, (path, rows) => {
      const expected = this.targets.get(path)
      if (!expected || expected.length !== rows.length) throw invalid()
      for (let i = 0; i < rows.length; i++) {
        if (JSON.stringify(field(rows[i], 'key')) !== expected[i]) throw invalid()
      }
      this.targets.delete(path)
    })
    if (this.targets.size) throw invalid()
  }
}
