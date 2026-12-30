/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Coherence PofConstants. Positive IDs (and zero) introduce sparse user types.
export const enum Tag {
  Short = -1, Integer = -2, Long = -3, BigInteger = -4, Float = -5, Double = -6, Quad = -7,
  Decimal32 = -8, Decimal64 = -9, Decimal128 = -10,
  Boolean = -11, Octet = -12, Binary = -13, Char = -14, String = -15,
  Date = -16, YearMonth = -17, Time = -18, TimeInterval = -19, Timestamp = -20, DayTime = -21,
  List = -22, UniformCollection = -23, Array = -24, UniformArray = -25, SparseArray = -26,
  UniformSparseArray = -27, Map = -28, UniformKeysMap = -29, UniformMap = -30,
  Identity = -31, Reference = -32,
  False = -33, True = -34, EmptyString = -35, EmptyCollection = -36, Null = -37,
  PositiveInfinity = -38, NegativeInfinity = -39, NaN = -40,
  MinusOne = -41, Zero = -42, TwentyTwo = -64
}

/** Scalar result hints understood by the Java PofExtractor. */
export const extractionTypes = Object.freeze({
  Short: Tag.Short, Integer: Tag.Integer, Long: Tag.Long, Float: Tag.Float, Double: Tag.Double,
  Boolean: Tag.Boolean, Octet: Tag.Octet, Binary: Tag.Binary, String: Tag.String
})

/** Other uniform array headers designate primitive arrays. */
export type UniformArrayType = 'String' | 'Binary' | 'BigInteger'

/** Scalar types supported by uniform POF collections, sparse arrays and maps. */
export type UniformType = UniformArrayType | 'Boolean' | 'Char' | 'Octet' | 'Short' | 'Integer' | 'Long' | 'Float' | 'Double'

export const uniformTags = Object.freeze({
  ...extractionTypes, BigInteger: Tag.BigInteger, Char: Tag.Char
} satisfies Record<UniformType, Tag>)

const names = Object.keys(uniformTags) as UniformType[]
const types = new Map<number, UniformType>(names.map(name => [uniformTags[name], name]))

export function uniformType (tag: number): UniformType {
  const type = types.get(tag)
  if (!type) throw new TypeError('Unsupported uniform POF type ' + tag)
  return type
}

export function isUniformType (type: string): type is UniformType {
  return names.includes(type as UniformType)
}

export function checkUniformType (type: UniformType): void {
  if (!isUniformType(type)) {
    throw new TypeError('Unsupported uniform POF type')
  }
}

export function checkArrayType (type: UniformType): asserts type is UniformArrayType {
  if (type !== 'String' && type !== 'BigInteger' && type !== 'Binary') {
    throw new TypeError('Unsupported uniform POF object array type')
  }
}
