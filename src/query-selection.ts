/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */
import { filter } from './filters'
import { JsonResultTree } from './json-result'
import type { KeyIdentity, KeySpace } from './key-identity'
import { PofSerializer } from './pof'
import type { util } from './util'

/** @internal One selection per request. Never enumerate the caller's keys again. */
export interface QuerySelection {
  associated?: boolean
  keys?: Set<KeyIdentity>
}

export function querySelection (serializer: util.Serializer, space: KeySpace,
                                predicate: filter.Filter, bytes: Uint8Array): QuerySelection {
  const keys = new Set<KeyIdentity>()
  if (serializer.format === 'json') {
    // A handler or toJSON can replace even the outer filter. Keep original
    // numeric tokens and ordered key fields from the actual request frame.
    const root = JSON.parse(Buffer.from(bytes).toString('utf8', 1))
    const alias = root['@class'].replace(/^util\./, '')
    if (alias !== 'filter.InKeySetFilter') return { associated: alias === 'filter.KeyAssociatedFilter' }
    const tree = new JsonResultTree(bytes, serializer)
    const items = tree.root.fields?.get('keys')?.items
    if (!items) throw new TypeError('Invalid JSON key set')
    for (const item of items) {
      const [id] = space.read(tree.frame(item))
      if (keys.has(id)) throw new TypeError('Duplicate JSON wire key')
      keys.add(id)
    }
  } else {
    // POF only accepts the exact built-in control. Read its boxed key nodes
    // without calling application writers again.
    if (!(predicate instanceof filter.InKeySetFilter)) return { associated: predicate instanceof filter.KeyAssociatedFilter }
    const codec = new PofSerializer()
    const root = codec.deserialize(bytes)
    const list = root.type === 'UserType' && root.typeId === 72 && root.fields.find(([i]) => i === 1)?.[1]
    if (!list || list.type !== 'List') throw new TypeError('Invalid POF key set')
    for (const item of list.value) keys.add(space.wireIdentity(codec.serialize(item)))
  }
  return { keys }
}

/** Each matching key can appear once. Nonmatches and missing entries need no row. */
export function takeQueryKey<K> (space: KeySpace, keys: Set<KeyIdentity>, bytes: Uint8Array): K {
  const [id, key] = space.read<K>(bytes)
  if (!keys.delete(id)) throw new Error('Unexpected or duplicate key in restricted query')
  return key
}
