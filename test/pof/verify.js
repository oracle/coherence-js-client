/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Run after npm run compile. The Java pack is an external, pinned input.
// node test/pof/verify.js < /path/to/manifest.json > /tmp/js-pof.json
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { PofSerializer } = require('../../lib/pof')

if (process.stdin.isTTY) throw new Error('Supply the S1 manifest on standard input')
const bytes = readFileSync(0)
assert.equal(createHash('sha256').update(bytes).digest('hex'),
  'e34da3f1a87982cd6c6d6d7353791baed09fe8e7cf2709a1e7b6e715157bdc07')
const manifest = JSON.parse(bytes.toString('utf8'))
assert.equal(manifest.revision, '1.0.0')
assert.equal(manifest.formatVersion, 1)
const codec = new PofSerializer()

// These are test-only schema bindings. The encoder receives typed semantic
// values, never the reference bytes. Small JSON numbers in nested S1 examples
// are explicitly Integer. The manifest represents every Long as decimal text.
const integer = value => ({ type: 'Integer', value })
const record = (typeId, fields, version = 0) => ({ type: 'UserType', typeId, version, fields })
const identity = () => record(52, [])
const gt10 = () => record(70, [[0, identity()], [1, integer(10)]])

function nested (value) {
  if (value === null) return { type: 'null' }
  if (typeof value === 'boolean') return { type: 'Boolean', value }
  if (typeof value === 'number') return integer(value)
  if (typeof value === 'string') return { type: 'String', value }
  if (Array.isArray(value)) return { type: 'List', value: value.map(nested) }
  return { type: 'Map', value: Object.entries(value).map(([k, v]) => [nested(k), nested(v)]) }
}

function input ({ id, type, value, typeId, version }) {
  switch (type) {
    case 'null': return { type: 'null' }
    case 'Long':
      assert.equal(typeof value, 'string')
      return { type, value: BigInt(value) }
    case 'Short': case 'Integer': case 'Float': case 'Double': case 'Boolean':
    case 'String': case 'int[]':
      return { type, value }
    case 'Binary': case 'byte[]':
      return { type, value: Buffer.from(value) }
    case 'List': return nested(value)
    case 'Map': {
      const result = nested(value)
      // JSON object keys were sorted when the pack was published.
      if (id === 'map-int-string-reversed') result.value.reverse()
      return result
    }
    case 'Account': case 'CompositeKey': {
      const schema = manifest.types.find(t => t.id === typeId && t.version === version)
      assert.equal(schema.name, type)
      const fields = schema.properties.map(p => [p.index, input({ type: p.type, value: value[p.name] })])
      return record(typeId, fields, version)
    }
    case 'AlwaysFilter': case 'IdentityExtractor': case 'Count':
      return record(typeId, [])
    case 'GreaterFilter': case 'EqualsFilter':
      return record(typeId, [[0, identity()], [1, integer(value.int32 ?? value.value)]])
    case 'MapEventFilter': {
      const predicate = value.predicate === 'always' ? record(61, []) : gt10()
      return record(typeId, [[0, integer(value.mask)], [1, predicate]])
    }
    case 'UniversalExtractor': return record(typeId, [[0, nested(value.name)]])
    case 'ExtractorProcessor': return record(typeId, [[0, identity()]])
    case 'SafeComparator': return record(typeId, [[0, nested(null)], [1, { type: 'Compact', value: true }]])
    case 'BigDecimalMax': return record(typeId, [[0, nested(false)], [1, identity()]])
    default: throw new Error('No S1 binding for ' + type)
  }
}

function comparable (node) {
  if (node.type === 'List') return node.value.map(comparable)
  if (node.type === 'Map') return new Map(node.value.map(([k, v]) => [comparable(k), comparable(v)]))
  return node
}

const generated = {}
for (const { rawHex, framedHex, canonical, ...v } of manifest.vectors) {
  const expected = input(v)
  const raw = codec.serializeRaw(expected)
  const framed = codec.serialize(expected)
  generated[v.id] = framed.toString('hex')
  assert.deepEqual(framed, Buffer.concat([Buffer.from([0x15]), raw]), v.id)
  if (canonical) {
    assert.equal(raw.toString('hex'), rawHex, v.id)
    assert.equal(generated[v.id], framedHex, v.id)
  }
  for (const actual of [
    codec.deserializeRaw(Buffer.from(rawHex, 'hex')),
    codec.deserialize(Buffer.from(framedHex, 'hex'), expected.type),
    codec.deserialize(framed)
  ]) {
    assert.deepEqual(comparable(actual), comparable(expected), v.id)
  }
}
assert.equal(Object.keys(generated).length, 49)
assert.equal(manifest.invalid.length, 5)
for (const v of manifest.invalid) {
  const input = Buffer.from(v.framedHex, 'hex')
  assert.throws(() => codec.deserialize(input, v.type), new RegExp(v.error, 'i'), v.id)
}
assert.deepEqual(manifest.presence.map(p => p.present ? generated[p.vector] : p.framedHex),
  ['', generated.null, generated['string-empty']])
console.log(JSON.stringify(generated, null, 2))
