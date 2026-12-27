/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { Filters, Extractors } = require('../../lib')
const { Account } = require('../pof/account')

function fault (code, message) {
  return Object.assign(new Error(message), { code })
}

function requireArg (condition, message) {
  if (!condition) throw fault('INVALID_REQUEST', message)
}

function text (value, name) {
  requireArg(typeof value === 'string' && value.length, 'Expected a nonempty ' + name)
  return value
}

function balance (value) {
  requireArg(typeof value === 'string' && /^(?:0|-?[1-9]\d{0,18})$/.test(value), 'Expected decimal int64')
  const number = BigInt(value)
  requireArg(BigInt.asIntN(64, number) === number, 'Out of int64 range')
  return number
}

function decode (format, input) {
  if (input === null) return null
  if (format === 'json') {
    requireArg(['number', 'string', 'boolean'].includes(typeof input), 'Expected a JSON scalar')
    if (typeof input === 'number') requireArg(Number.isSafeInteger(input), 'Expected a safe integer')
    return input
  }
  requireArg(input && typeof input === 'object', 'Expected a typed POF value')
  if (input.typeId === 10002 && input.version === 2) {
    const fields = input.fields
    requireArg(typeof fields?.owner === 'string' && typeof fields.currency === 'string', 'Invalid Account fields')
    return new Account(fields.owner, balance(fields.balance), fields.currency)
  }
  const value = input.value
  switch (input.root) {
    case 'Long': return balance(value)
    case 'Integer':
      requireArg(Number.isInteger(value) && value >= -2147483648 && value <= 2147483647, 'Expected int32')
      return value
    case 'Boolean':
      requireArg(typeof value === 'boolean', 'Expected a Boolean')
      return value
    case 'String':
      requireArg(typeof value === 'string', 'Expected a String')
      return value
    default: throw fault('UNSUPPORTED', 'Unsupported POF root')
  }
}

function encode (format, value) {
  if (value === null || format === 'json') return value
  if (value instanceof Account) {
    const { owner, balance, currency } = value
    return { typeId: 10002, version: 2, fields: { owner, balance: balance.toString(), currency } }
  }
  if (typeof value === 'bigint') return { root: 'Long', value: value.toString() }
  if (Number.isInteger(value)) return { root: 'Integer', value }
  if (typeof value === 'string') return { root: 'String', value }
  if (typeof value === 'boolean') return { root: 'Boolean', value }
  throw fault('UNSUPPORTED', 'Unexpected POF result')
}

function presence (format, present, value) {
  return present ? { present, value: encode(format, value) } : { present }
}

function predicate (format, input) {
  if (input?.kind === 'always') return Filters.always()
  if (input?.kind !== 'greaterThan') throw fault('UNSUPPORTED', 'Expected always or greaterThan')
  const threshold = Number.isInteger(input.threshold) ? input.threshold : decode(format, input.threshold)
  requireArg(Number.isInteger(threshold), 'Expected an integer threshold')
  return Filters.greater(Extractors.identity(), threshold)
}

function entries (format, rows) {
  return Array.from(rows, ([key, value]) => ({ key, value: encode(format, value) }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)))
}

module.exports = { fault, requireArg, text, balance, decode, encode, presence, predicate, entries }
