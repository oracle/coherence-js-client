/*
 * Copyright (c) 2026 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { pof } = require('../../lib')
const { PofContext } = require('../../lib/pof-context')
const { v2 } = require('./portable')
const { editAccount } = require('./future')

const digest = '3b09e5ce6cf71033af94934d0e4c7f61fce364a0ebf7abdf60a920061262cb92'
const frames = require('./fixtures')('Uniform', digest)
const strings = ['', 'a', 'π']
const big = [new pof.BigInteger(1n), new pof.BigInteger(1n << 91n)]
const binary = [Buffer.of(10, 11), Buffer.alloc(0)]
const integers = [-1, 0, 1, 2147483647]
const nullable = ['before', null, 'after']
const amounts = [['a', 0n], ['b', 9007199254740993n]]

const values = {
  strings: new pof.UniformCollection('String', strings),
  integers: new pof.UniformCollection('Integer', integers),
  longs: new pof.UniformCollection('Long', [-1n, 0n, 9007199254740993n]),
  chars: new pof.UniformCollection('Char', [...'a€\0'].map(c => new pof.Character(c))),
  flags: new pof.UniformCollection('Boolean', [false, true]),
  shorts: new pof.UniformCollection('Short', [new pof.Int16(-1), new pof.Int16(32767)]),
  octets: new pof.UniformCollection('Octet', [new pof.Octet(255), new pof.Octet(0)]),
  floats: new pof.UniformCollection('Float', [new pof.Float32(-0), new pof.Float32(1.5)]),
  doubles: new pof.UniformCollection('Double', [Number.NEGATIVE_INFINITY, 1.5]),
  binary: new pof.UniformCollection('Binary', binary),
  big: new pof.UniformCollection('BigInteger', big),
  binaryArray: new pof.ObjectArray(binary, 'Binary'),
  bigArray: new pof.ObjectArray(big, 'BigInteger'),
  empty: new pof.UniformCollection('Long', []),
  nullable,
  stringArray: new pof.ObjectArray(strings, 'String'),
  nullableArray: new pof.ObjectArray(nullable),
  boxed: Int32Array.from(integers),
  sparse: new pof.SparseArray(18, [[2, 'a'], [17, '']], 'String'),
  keys: new pof.UniformMap('String', [['', 1], ['a', 1n], ['b', null]]),
  map: new pof.UniformMap('String', amounts, 'Long'),
  nullableMap: new Map([...amounts, ['c', null]])
}

// Java storage materializes the container and writes individually tagged elements.
function converted (value) {
  if (value instanceof pof.UniformCollection) return [...value.values]
  if (value instanceof pof.UniformMap) return new Map(value.entries)
  if (value instanceof pof.ObjectArray) return new pof.ObjectArray(value.values)
  if (value instanceof pof.SparseArray) return new pof.SparseArray(value.length, value.entries)
  return value
}

function editUniform () {
  const context = new PofContext([v2])
  const prefix = Buffer.from('15929c0103004e0341646101422a024e0345555203', 'hex')
  return Object.entries(frames).map(([name, root]) => {
    const input = Buffer.concat([prefix, root.subarray(1), Buffer.of(0x40)])
    return editAccount(context, name, input, root)
  })
}

if (require.main === module) console.log(editUniform().join(' '))
module.exports = { digest, values, converted, frames, editUniform }
