/*
 * Copyright (c) 2027 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { InverseComparator, SafeComparator } from '../../comparators'
import type { filter } from '../../filters'
import { PofSerializer, type PofValue } from '../../pof'
import { PofFrame } from '../../pof-frame'
import { FrozenOrder, PageFilter, type QueryPager } from '../../query-pager'
import { ViewPredicate } from '../../view-predicate'
import type { util } from '../../util'
import type { KeyIdentity, KeySpace } from '../../key-identity'
import type { Command } from './connection'
import { canonical } from './keys'
import { maxRows, type KeyRow, type Row } from './operations'
import { flag, frame, maxFrame, rejection, reply, requireWire, yes, type Fields } from './protocol'
import type { Requests } from './requests'
import type { QueryRow } from './query'

const wire = new PofSerializer()
const same = (a: PofValue, b: PofValue) => wire.serializeRaw(a).equals(wire.serializeRaw(b))

function integer (v: PofValue): number {
  requireWire((v.type === 'Integer' || v.type === 'Compact') && typeof v.value === 'number' && Number.isInteger(v.value))
  return v.value as number
}

/** LimitFilter's structured member/skips cookie is unrelated to transfer 6→3. */
function cookie (v: PofValue) {
  requireWire(wire.serializeRaw(v).length <= 64 * 1024)
  if (v.type === 'null') return undefined
  requireWire(v.type === 'Object[]' && !v.elementType && v.value.length === 3)
  const [members, local, global] = v.value
  const skip = integer(local), total = integer(global)
  if (members.type === 'null') requireWire(skip === -1 && total === -1)
  else {
    requireWire(members.type === 'Object[]' && !members.elementType && members.value.length > 0)
    const ids = members.value.map(integer)
    requireWire(ids.every(id => id > 0) && new Set(ids).size === ids.length && skip >= 0 && total >= skip)
  }
  return v
}

export interface PageState {
  readonly check: () => void
  readonly cookie?: PofValue
}
export interface PageSpec {
  readonly filter: PofValue
  readonly size: number
  readonly number: number
  readonly ordered: boolean
  readonly keys: boolean
}

function filterState (actual: PofValue, spec: PageSpec) {
  const expected = spec.filter
  requireWire(actual.type === 'UserType' && actual.typeId === 78 && actual.version === 0 && expected.type === 'UserType')
  const fields = new Map(actual.fields), own = new Map(expected.fields)
  requireWire(fields.size === (fields.has(2) ? 6 : 5) && actual.fields.every(([i]) => i >= 0 && i <= 5))
  requireWire(fields.has(0) && same(fields.get(0)!, own.get(0)!) && fields.has(1) && integer(fields.get(1)!) === spec.size)
  requireWire((fields.has(2) ? integer(fields.get(2)!) : 0) === spec.number)
  requireWire(fields.has(3) && same(fields.get(3)!, own.get(3)!) && fields.get(4)?.type === 'null' && fields.get(5)?.type === 'null')
}

/** A numbered page has exactly one response. Never resume a transfer cookie. */
export function pageCommand (space: KeySpace, spec: PageSpec, previous?: PofValue): Command<{ rows: (KeyRow | Row)[], cookie?: PofValue }> {
  const fields: Fields = [[1, spec.filter]]
  if (spec.keys) fields.push([2, yes])
  if (previous) fields.push([4, previous])
  return (channel, id, version = 10) => ({
    bytes: frame(channel, 41, version, [[0, { type: 'Long', value: id }], ...fields]),
    read: body => {
      requireWire(body.length <= maxFrame)
      const fields = reply(body, channel, version, id, 1000)
      if (flag(fields[0], 1)) rejection()
      requireWire(fields.length === 4 && fields[0][0] === 2 && integer(fields[0][1]) === (spec.keys ? 1 : 2))
      requireWire(fields[1][0] === (spec.keys ? 4 : 5) && fields[2][0] === 7 && fields[3][0] === 8)
      filterState(fields[2][1], spec)
      const state = cookie(fields[3][1])
      if (spec.ordered) requireWire(state === undefined)
      const data = fields[1][1]
      requireWire(spec.keys ? data.type === 'List' : data.type === 'Map')
      const seen = new Set<KeyIdentity>()
      const rows: (KeyRow | Row)[] = []
      const key = (v: PofValue) => {
        requireWire(v.type === 'Binary')
        const bytes = new PofFrame(canonical(v.value)).toBuffer(), identity = space.wireIdentity(bytes)
        requireWire(!seen.has(identity))
        seen.add(identity)
        return bytes
      }
      if (data.type === 'List') {
        requireWire(data.value.length <= maxRows)
        for (const v of data.value) rows.push({ key: key(v) })
      } else if (data.type === 'Map') {
        requireWire(data.value.length <= maxRows)
        for (const [k, v] of data.value) {
          requireWire(v.type === 'Binary')
          rows.push({ key: key(k), value: new PofFrame(v.value) })
        }
      }
      if (!spec.ordered) requireWire(rows.length <= spec.size)
      return { rows, cookie: state }
    }
  })
}

// Only intrinsic Java comparable values; never run application readers for
// candidates discarded before the requested offset. Preserve numeric width.
function rank (row: Row) {
  const v = wire.deserialize(row.value.toBuffer())
  if (v.type === 'null') return { type: 'null', value: null }
  if (v.type === 'Compact') {
    if (typeof v.value === 'number' && Number.isInteger(v.value)) return { type: 'Integer', value: v.value }
    if (typeof v.value === 'boolean') return { type: 'Boolean', value: v.value }
    if (v.value === '') return { type: 'String', value: v.value }
  }
  if (v.type === 'Short' || v.type === 'Integer' || v.type === 'Long' || v.type === 'Boolean' || v.type === 'String') return v
  throw new TypeError('Native ordered pages require homogeneous integral, boolean or string values, or null')
}

export function nativePager<K, V, T> (requests: Requests<K, V>, active: () => boolean,
                                     project: (row: QueryRow<K, V>) => T, predicate: filter.Filter,
                                     size: number, order?: util.Comparator, keys = false): QueryPager<T> {
  if (!active()) throw new Error('Extend cache inactive')
  if (!Number.isInteger(size) || size < 1 || size > maxRows) throw new RangeError('Invalid native page size')
  const source = new ViewPredicate(predicate, requests.codec)
  const frozen = order === undefined ? undefined : new FrozenOrder(order, requests.codec)
  let reverse = false
  if (frozen) {
    if (keys) throw new TypeError('Key pages do not support ordering')
    const bytes = requests.codec.serializeControl('comparator', frozen)
    const allowed = (value: util.Comparator) => bytes.equals(requests.codec.serializeControl('comparator', value))
    if (allowed(new InverseComparator())) reverse = true
    else if (!allowed(new SafeComparator())) throw new TypeError('Unsupported native page comparator')
  }
  let busy = false, current = -1, done = false
  let state: PageState | undefined
  const owner = () => { if (!active()) throw new Error('Extend cache inactive') }
  async function fetch (number: number, signal?: AbortSignal, advance = false) {
    owner()
    signal?.throwIfAborted()
    if (busy) throw new Error('Page request already active')
    if (!Number.isInteger(number) || number < 0 || number >= Math.floor(0x7fffffff / size) ||
        (frozen && number >= Math.floor(maxRows / size))) throw new RangeError('Page outside native offset range')
    // Even a completed pager must reject stale bindings instead of hiding loss.
    if (number !== 0) state?.check()
    if (advance && done) return []
    busy = true
    try {
      const spec: PageSpec = { filter: wire.deserialize(requests.codec.serializeControl('filter',
        new PageFilter(source, size, number, frozen))), size, number, keys, ordered: !!frozen }
      const result = await requests.page(spec, number === 0 ? undefined : state, signal)
      const check = () => { owner(); result.check(); signal?.throwIfAborted() }
      check()
      let rows = result.rows
      if (frozen) {
        const ranked = rows.map(row => { check(); return { row, rank: rank(row as Row) } })
        const types = new Set(ranked.filter(x => x.rank.type !== 'null').map(x => x.rank.type))
        if (types.size > 1) throw new TypeError('Incompatible Java value types in ordered page')
        ranked.sort((a, b) => {
          check()
          const x = a.rank.value, y = b.rank.value
          const comparison = x === y ? 0 : x === null ? -1 : y === null ? 1 : x < y ? -1 : 1
          return reverse ? -comparison : comparison
        })
        rows = ranked.slice(number * size, (number + 1) * size).map(x => x.row)
      }
      const values = rows.map(row => {
        check()
        const [, key] = requests.space.read<K>(row.key)
        check()
        const value = keys ? undefined : requests.codec.deserialize((row as Row).value.toBuffer())
        check()
        const valueOut = project({ key, value: value as V, bytes: row.key })
        check()
        return valueOut
      })
      check()
      state = result.state
      current = number
      done = values.length < size
      return values
    } finally { busy = false }
  }
  return Object.freeze({
    page: (n: number, signal?: AbortSignal) => fetch(n, signal),
    next: (signal?: AbortSignal) => fetch(current + 1, signal, true),
    previous: (signal?: AbortSignal) => fetch(current - 1, signal)
  })
}
