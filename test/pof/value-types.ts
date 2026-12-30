/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { Extractors, filter, Filters, pof, PofFrame, type NamedCache, type PofProperty, type PofType } from '../../lib'

// Compile the documented public paths against the package declarations.
export const boxedId: PofProperty = { index: 1, name: 'id', type: 'Long', boxed: true }

export async function ranges (cache: NamedCache<string, bigint>): Promise<void> {
  const identity = Extractors.identity()
  await cache.keys(Filters.between(identity, 1n, 3n))
  await cache.keys(new filter.BetweenFilter(identity, 1n, 3n, undefined, false))
}

export async function check (cache: NamedCache<pof.Int16, pof.Float32>): Promise<void> {
  const id = new pof.Int16(1)
  await cache.set(id, new pof.Float32(0.1))
  const score: pof.Float32 | null = await cache.get(id)
  const data = new pof.UserType(10002, 2, [[0, 'Ada'], [1, 42n], [2, 'EUR']])
  const frame: PofFrame = pof.encode(data)
  const result = pof.decode(frame)
  console.log(result instanceof pof.UserType && result.fields, score?.value)
  // @ts-expect-error Different POF widths are distinct even for identical numeric values.
  await cache.set(id, new pof.Float64(1))
  // @ts-expect-error A single byte cannot replace a Short key.
  await cache.get(new pof.Octet(1))
}

export async function quantities (cache: NamedCache<pof.BigInteger, pof.Timestamp>): Promise<void> {
  const zone: pof.TimeZone = { hours: -3, minutes: 30 }
  const day = new pof.Date(2000, 2, 29)
  const clock = new pof.Time(3, 4, 5, 123456789, zone)
  const key = new pof.BigInteger(1n << 91n)
  await cache.set(key, new pof.Timestamp(day, clock))
  await cache.set(key, pof.Timestamp.fromDate(new Date(0)))
  // @ts-expect-error A Java Long key and BigInteger key are distinct.
  await cache.get(1n)
  const field: PofProperty = { index: 0, name: 'amounts', type: 'long[]' }
  pof.encode([new pof.CharArray(field.name), new pof.BooleanArray([false]), BigInt64Array.of(9007199254740993n)])
}

export async function tagged (cache: NamedCache<string, pof.ObjectArray>): Promise<void> {
  const zero: pof.Char = new pof.Character('\0')
  const amount = new pof.BigDecimal(12345600n, 4)
  const charges = new pof.SparseArray<pof.BigDecimal | null>(10, [[0, null], [9, amount]])
  const billing = new pof.ObjectArray([zero, charges, new pof.YearMonthInterval(1, 2),
    new pof.DayTimeInterval(-1, 0, 0, 0), new pof.TimeInterval(4, 5, 6, 700)])
  await cache.set('invoice', billing)
  const property: PofProperty = { index: 3, name: 'charges', type: 'SparseArray' }
  console.log(property, amount.toDecimal().toFixed(amount.scale), (await cache.get('invoice'))?.values)
  // @ts-expect-error Use an exact bigint coefficient.
  pof.encode(new pof.BigDecimal(1.25, 2))
  // @ts-expect-error A POF List and Object[] have different wire tags.
  await cache.set('invoice', [amount])
}

export async function uniform (cache: NamedCache<string, pof.UniformMap<string, bigint>>): Promise<void> {
  const balances = new pof.UniformMap('String', [['Ada', 42n]], 'Long')
  await cache.set('balances', balances)
  const type: pof.UniformType | undefined = (await cache.get('balances'))?.valueType
  const strings: pof.UniformArrayType = 'String'
  const field: PofProperty = { index: 1, name: 'names', type: 'UniformCollection' }
  const names = new pof.UniformCollection(strings, ['Ada', 'Sam'])
  pof.encode([new pof.SparseArray(8, [[6, 1n]], type), new pof.ObjectArray(names.values, strings)])
  console.log(field, balances.entries)
  // @ts-expect-error A uniform Integer array uses Int32Array.
  pof.encode(new pof.ObjectArray([1], 'Integer'))
  // @ts-expect-error A decimal requires an individual tag.
  pof.encode(new pof.UniformCollection('BigDecimal', []))
}

class Person { name: string | null = null }
class Employee extends Person { balance = 0n }

export const portableTypes: PofType[] = [
  { portable: true, typeId: 10110, version: 1, ctor: Person, properties: [{ index: 0, name: 'name', type: 'String' }] },
  { portable: true, typeId: 10101, version: 2, ctor: Employee, properties: [{ index: 0, name: 'balance', type: 'Long' }] }
]

export function editEmployee (value: Employee): Employee {
  const version: number = pof.dataVersion(value, 10110)
  // @ts-expect-error A Long property must stay a bigint.
  pof.withChanges(value, { balance: 3 })
  return pof.withChanges(value, { name: version ? 'Grace' : null, balance: 43n })
}

export function records (frame: PofFrame) {
  const field: PofFrame | undefined = frame.property(1, 2)
  const updated = frame.withProperty(field, 1, 3)
  const root = new pof.GraphRecord(10020, 0, [[0, 'name']])
  root.fields.push([1, root])
  const copy: pof.GraphRecord = pof.decodeGraph(pof.encodeGraph(root))
  // @ts-expect-error A value-only record cannot track references.
  pof.encodeGraph(new pof.UserType(10020, 0, []))
  return { updated, copy }
}
