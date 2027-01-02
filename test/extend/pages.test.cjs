/* Copyright (c) 2027 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Filters, Extractors, SafeComparator, InverseComparator } = require('../../lib')
const { PofContext } = require('../../lib/pof-context')
const { PofSerializer } = require('../../lib/pof')
const { Keys } = require('../../lib/internal/extend/keys')
const { createCache } = require('../../lib/internal/extend/cache')
const { frame, FrameReader, binary } = require('../../lib/internal/extend/protocol')
const codec = new PofContext(), wire = new PofSerializer()
const nil = { type: 'null' }, int = value => ({ type: 'Integer', value })
const arr = value => ({ type: 'Object[]', value })
const cookie = arr([arr([int(1)]), int(2), int(2)])
const body = bytes => new FrameReader().push(bytes)
function script(answer) {
  const calls = []; let epoch = 0, alive = true
  const check = () => { if (!alive) throw Error('released') }
  const channel = { keys: new Keys(codec), check, timeout: 5000,
    guard() { const e = epoch; return () => { check(); if (e !== epoch) throw Error('generation changed') } },
    invalidateReads() { epoch++ }, release: async () => { alive = false },
    async execute(action, signal = new AbortController().signal) {
      check(); return action(async build => {
        const id = BigInt(calls.length + 1), req = build(7, id, 11)
        const control = wire.deserializeRaw(body(req.bytes).subarray(1)); calls.push(control)
        const fields = await answer(control, calls.length)
        return req.read(body(frame(7, 1000, 11, [[0, { type: 'Long', value: id }], ...fields])))
      }, signal)
    }
  }
  const cache = createCache('pages', channel, codec, () => {}).cache
  return { cache, calls, channel, gap: () => { epoch++ } }
}
function response(req, pairs, token = nil) {
  const fields = new Map(req.fields), keys = fields.has(2)
  return [[2, { type: 'Compact', value: keys ? 1 : 2 }],
    [keys ? 4 : 5, keys ? { type: 'List', value: pairs.map(([k]) => binary(codec.serialize(k))) }
      : { type: 'Map', value: pairs.map(([k,v]) => [binary(codec.serialize(k)), binary(codec.serialize(v))]) }],
    [7, fields.get(1)], [8, token]]
}
test('native numbered pages use separate filter state, retain null and duplicate values', async () => {
  const s = script((req, n) => response(req, n === 1 ? [['a', null], ['b', null]] : [], n === 1 ? cookie : nil))
  const p = s.cache.valuePager(Filters.always(), 2)
  assert.deepEqual(await p.next(), [null, null]); assert.deepEqual(await p.next(), [])
  assert.deepEqual(await p.next(), []); assert.equal(s.calls.length, 2)
  assert.equal(s.calls[0].typeId, 41)
  assert.deepEqual(s.calls[1].fields.map(([i]) => i), [0, 1, 4])
  assert.deepEqual(new Map(s.calls[1].fields).get(4), cookie)
})
module.exports = { script, response, cookie, nil, int, arr, codec }

for (const [name, order, expected] of [
  ['ascending', new SafeComparator(), [null, 1, 2, 2, 2, 3, 4, 43]],
  ['descending', new InverseComparator(), [43, 4, 3, 2, 2, 2, 1, null]]
]) test(name + ' sorts the full unsorted candidate prefix then slices exactly once', async () => {
  const values = [['last',43],['c',2],['null',null],['a',2],['one',1],['d',3],['b',2],['e',4]]
  const s = script(req => response(req, values))
  const p = s.cache.entryPager(Filters.always(), 3, order)
  const output = [...await p.next(), ...await p.next(), ...await p.next()]
  assert.deepEqual(output.map(x => x.value), expected)
  assert.deepEqual(output.filter(x => x.value === 2).map(x => x.key), ['c','a','b'])
  assert.deepEqual(await p.next(), [])
  assert.equal(s.calls.length, 3)
  assert.deepEqual((await p.previous()).map(x => x.value), expected.slice(3,6))
  assert.deepEqual((await p.page(0)).map(x => x.value), expected.slice(0,3))
})

test('keys-only pages retain wide key identity and omit values', async () => {
  const s = script(req => response(req, [[42,null],[42n,0]]))
  assert.deepEqual(await s.cache.keyPager(Filters.always(), 3).next(), [42,42n])
  assert.deepEqual(s.calls[0].fields.map(([i]) => i), [0,1,2])
})

test('page zero is an explicit reset; completed pagers still reject a lost generation', async () => {
  const s = script(req => response(req, [])), p = s.cache.keyPager(Filters.always(), 2)
  assert.deepEqual(await p.next(), []); s.gap()
  await assert.rejects(p.next(), /generation/); assert.equal(s.calls.length, 1)
  assert.deepEqual(await p.page(0), [])
  await s.cache.release(); await assert.rejects(p.page(0), /inactive|released/)
})

test('discard a reply and buffered rows after a gap or caller cancellation', async () => {
  for (const cause of ['gap','abort']) {
    const controller = new AbortController()
    const s = script(req => { cause === 'gap' ? s.gap() : controller.abort(); return response(req, [['a',1]]) })
    await assert.rejects(s.cache.entryPager(Filters.always(), 2).next(controller.signal))
  }
})

test('an application key decoder cannot retire a page and expose the remaining rows', async () => {
  const s = script(req => response(req, [['a',1],['b',2]]))
  const original = codec.deserialize
  let reads = 0
  codec.deserializeKey = function (...args) { const value = original.apply(this,args); ++reads; s.gap(); return value }
  try { await assert.rejects(s.cache.entryPager(Filters.always(), 2).next(), /generation/); assert.equal(reads,1) }
  finally { delete codec.deserializeKey }
})

test('single in-flight page and canceled admission do not advance the cursor', async () => {
  let resolve
  const s = script(req => new Promise(r => { resolve = () => r(response(req, [['a',1]])) }))
  const p = s.cache.valuePager(Filters.always(), 2)
  const first = p.next(); await assert.rejects(p.next(), /already active/); resolve(); await first
  const c = new AbortController(); c.abort()
  await assert.rejects(p.page(0,c.signal), { name: 'AbortError' }); assert.equal(s.calls.length,1)
})

for (const bad of [
  ['transfer cookie', fields => fields.splice(2,0,[6,binary(Buffer.of(1))])],
  ['returned page', fields => fields[2][1].fields.splice(2,0,[2,int(4)])],
  ['returned size', fields => fields[2][1].fields[1][1] = int(7)],
  ['returned predicate', fields => fields[2][1].fields[0][1] = { type:'UserType',typeId:80,version:0,fields:[] }],
  ['returned order', fields => fields[2][1].fields[2][1] = int(1)],
  ['anchor', fields => fields[2][1].fields[3][1] = int(1)],
  ['duplicate key', fields => fields[1][1].value.push(fields[1][1].value[0])],
  ['bad value frame', fields => fields[1][1].value[0][1] = binary(Buffer.of(21))],
  ['extra field', fields => fields.push([9,nil])],
  ['wrong format', fields => fields[0][1] = int(1)],
  ['wrong container', fields => fields[1][1] = { type:'List',value:[] }],
  ['wrong response collection field', fields => fields[1][0] = 4]
]) test('reject ' + bad[0] + ' without committing page state', async () => {
  const s = script(req => { const out = response(req, [['a',1]]); bad[1](out); return out })
  await assert.rejects(s.cache.entryPager(Filters.always(), 2).next())
  assert.equal(s.calls.length, 1)
})
for (const invalid of [
  { type:'List',value:[] }, arr([]), arr([nil,int(0),int(-1)]), arr([arr([]),int(0),int(0)]),
  arr([arr([int(0)]),int(0),int(0)]), arr([arr([int(1),int(1)]),int(0),int(0)]),
  arr([arr([int(1)]),int(3),int(2)]), arr([arr([int(1)]),int(-1),int(0)]),
  arr([arr([{type:'Long',value:1n}]),int(0),int(0)]), binary(Buffer.alloc(65537))
]) test('reject malformed structured filter cookie ' + JSON.stringify(invalid,(_,v)=>typeof v==='bigint'?String(v):v).slice(0,100), async () => {
  const s = script(req => response(req, [], invalid))
  await assert.rejects(s.cache.keyPager(Filters.always(), 2).next())
})

test('reject ordered member cookie and excess unordered rows', async () => {
  const s = script(req => response(req, [['a',1],['b',2],['c',3]], cookie))
  await assert.rejects(s.cache.valuePager(Filters.always(),2,new SafeComparator()).next())
  await assert.rejects(s.cache.keyPager(Filters.always(),2).next())
})

test('frozen predicate; restrictions and unsupported orders fail before admission', async () => {
  const s = script(req => response(req, []))
  for (const order of [new SafeComparator(false), new SafeComparator(new InverseComparator()), {}]) {
    assert.throws(()=>s.cache.valuePager(Filters.always(),2,order))
  }
  assert.throws(()=>s.cache.keyPager(Filters.always().forKeys(new Set(['a'])),2))
  for (const size of [0,-1,1.5,Infinity,1048577]) assert.throws(()=>s.cache.keyPager(Filters.always(),size))
  const p = s.cache.keyPager(Filters.always(),2)
  await assert.rejects(p.previous(), RangeError)
  await assert.rejects(p.page(0x7fffffff), RangeError)
  assert.equal(s.calls.length,0)
})

test('natural ranks preserve Java width, booleans, UTF-16 and reject mixed widths', async () => {
  for (const values of [[false,true], ['\ud800\udc00','\ue000'],[42n,9007199254740993n]]) {
    const s=script(req=>response(req,values.slice().reverse().map((v,i)=>[i,v])))
    assert.deepEqual(await s.cache.valuePager(Filters.always(),2,new SafeComparator()).next(),values)
  }
  const s=script(req=>response(req,[[1,42],[2,42n]]))
  await assert.rejects(s.cache.valuePager(Filters.always(),2,new SafeComparator()).next(), /Incompatible/)
})

test('check the original generation again after waiting for admission', async () => {
  const s=script(req=>response(req,[['a',1]])), p=s.cache.keyPager(Filters.always(),1)
  await p.next()
  const execute=s.channel.execute
  s.channel.execute=function (...args) { s.gap(); return execute.apply(this,args) }
  await assert.rejects(p.next(),/generation/)
  assert.equal(s.calls.length,1)
})

test('freeze the original predicate before any page and ignore mutable caller fields', async () => {
  const predicate=Filters.greater(Extractors.identity(),1)
  const expected=codec.serializeControl('filter',predicate)
  const s=script(req=>{
    const selected=new Map(new Map(req.fields).get(1).fields).get(0)
    assert.deepEqual(wire.serialize(selected),expected)
    return response(req,[])
  })
  const p=s.cache.keyPager(predicate,2)
  predicate.value=99
  await p.next()
})

test('accept the terminal member cookie and never promote it into a transfer', async () => {
  const end=arr([nil,int(-1),int(-1)])
  const s=script(req=>response(req,[],end))
  assert.deepEqual(await s.cache.keyPager(Filters.always(),2).next(),[])
})

test('an ordered prefix cannot invoke an application value reader', async () => {
  const original=codec.deserialize
  let calls=0
  codec.deserialize=function (...args) { calls++; return original.apply(this,args) }
  const s=script(req=>response(req,[['a',1.5]]))
  try { await assert.rejects(s.cache.valuePager(Filters.always(),2,new SafeComparator()).next(),/intrinsic|homogeneous/); assert.equal(calls,0) }
  finally { codec.deserialize=original }
})
