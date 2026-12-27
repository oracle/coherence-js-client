/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

// Run after npm run compile. The Java pack is an external, pinned input.
// node test/pof/verify.js < /path/to/manifest.json > /tmp/js-pof.json
const assert = require('node:assert/strict')
const { pof, PofFrame, util, Aggregators, Extractors, Filters, Processors, SafeComparator } = require('../../lib')
const readManifest = require('./manifest')
const { readFileSync } = require('node:fs')
const { PofContext } = require('../../lib/pof-context')
const { keyType, CompositeKey, v1, v2 } = require('./portable')
const { PofSerializer } = require('../../lib/pof')

if (process.stdin.isTTY) throw new Error('Supply the S1 manifest on standard input')
const manifest = readManifest(readFileSync(0))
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
  const original = Buffer.from(framedHex, 'hex')
  assert.deepEqual(new PofFrame(original).toBuffer(), original, v.id)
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
  assert.throws(() => new PofFrame(input), Error, v.id)
  assert.throws(() => codec.deserialize(input, v.type), new RegExp(v.error, 'i'), v.id)
}
assert.deepEqual(manifest.presence.map(p => p.present ? generated[p.vector] : p.framedHex),
  ['', generated.null, generated['string-empty']])
// Verify the application bindings as well as the low-level typed frames.
const old = new PofContext([v1, keyType])
const current = new PofContext([v2, keyType])
const frame = id => Buffer.from(generated[id], 'hex')
const key = new CompositeKey('west', 9007199254740993n)
assert.deepEqual(current.serialize(key), frame('composite-key'))
assert.deepEqual(old.deserialize(frame('composite-key')), key)
assert.equal(current.deserialize(frame('account-v1')).currency, null)
const account = old.deserialize(frame('account-v2'))
account.balance++
assert.deepEqual(old.serialize(account), frame('account-v2-after-v1-edit'))
assert.equal(current.deserialize(old.serialize(account)).currency, 'EUR')

// Exercise the production builder and request field for each supported S1 control.
const requests = new util.RequestFactory('verify', '', current)
const self = Extractors.identity()
const greater = Filters.greater(self, 10)
const always = Filters.always()
const ada = new pof.UserType(10002, 2, [[0, 'Ada'], [1, 42n], [2, 'EUR']])
assert.deepEqual(pof.encode(ada).toBuffer(), frame('account-v2'))
assert.deepEqual(pof.decode(new PofFrame(frame('account-v2'))), ada)
const controls = {
  'always-filter': requests.keySet(always).getFilter_asU8(),
  'greater-identity-ten': requests.entrySet(greater).getFilter_asU8(),
  'equals-filter': requests.values(Filters.equal(self, 7)).getFilter_asU8(),
  'identity-extractor': requests.removeIndex(self).getExtractor_asU8(),
  'universal-extractor': requests.addIndex(Extractors.extract('getName')).getExtractor_asU8(),
  'count-aggregator': requests.aggregate(Aggregators.count()).getAggregator_asU8(),
  'extractor-processor': requests.invoke('a', Processors.extract()).getProcessor_asU8(),
  'safe-comparator': requests.values(always, new SafeComparator()).getComparator_asU8()
}
for (const [action, mask] of Object.entries(manifest.view.masks)) {
  for (const [name, predicate] of [['always', always], ['gt10', greater]]) {
    const request = requests.mapListenerRequest(true, Filters.event(predicate, mask), action === 'remove')
    controls[`map-event-${action}-${name}`] = request.getFilter_asU8()
  }
}
assert.equal(Object.keys(controls).length, 12)
for (const [id, bytes] of Object.entries(controls)) {
  const java = manifest.vectors.find(v => v.id === id)
  assert.equal(Buffer.from(bytes).toString('hex'), java.framedHex, id)
}

// Replay the Java typed writes. The original frame JSON stays suitable for the S1 Java reader.
const { typeId, version, vectors } = manifest.portable
const types = { writeInt: 'Integer', writeLong: 'Long', writeBoolean: 'Boolean', writeString: 'String' }
class Portable {
  constructor (fields) { Object.assign(this, fields) }
}

function argument (method, value) {
  if (method === 'writeLong') return BigInt(value)
  if (method === 'writeInt') return Number(value)
  return value
}

assert.equal(vectors.length, 7)
for (const { id, calls, framedHex } of vectors) {
  const bytes = Buffer.from(framedHex, 'hex')
  assert.deepEqual(new PofFrame(bytes).toBuffer(), bytes, id)
  const properties = calls.map(([method, index]) => ({ index, name: 'p' + index, type: types[method] }))
  const context = new PofContext([{ typeId, version, ctor: Portable, properties }])
  const input = new Portable()
  for (const [method, index, value] of calls) {
    input['p' + index] = argument(method, value)
  }
  assert.deepEqual(context.deserialize(Buffer.from(framedHex, 'hex')), input)
  const actual = context.serialize(input).toString('hex')
  assert.equal(actual, framedHex, id)
}
console.log(JSON.stringify(generated, null, 2))
