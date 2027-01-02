/* Copyright (c) 2027 Oracle and/or its affiliates.
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl. */
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createHash, randomUUID } = require('node:crypto')
const { execFileSync, spawn } = require('node:child_process')
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { delimiter, join, resolve } = require('node:path')
const { createInterface } = require('node:readline')
const { ports } = require('./ports.cjs')
const { relay } = require('./relay.cjs')
const { Session, Filters, SafeComparator, InverseComparator } = require('../../lib')
const profiles = [
  ['14.1.1-0-29','EXTEND_COHERENCE_V10_JAR','a8fd356687c41e3654edf6b549badbe1e93a6bc4d251d74438a731a71a6efa9a'],
  ['14.1.2-0-10','EXTEND_COHERENCE_V11_JAR','4353be734cad788209355a5f369e5551d5bbb43ec9d02d731791e0258063b403'],
  ['15.1.1-0-6','EXTEND_COHERENCE_V12_JAR','a74e7c68e78350076a94713cac6751409fb093e4ea03140fd6b73806260a1fc9'],
  ['26.10','EXTEND_COHERENCE_JAR','1c973969ab3a469d4aa9d7a4d9a1d6841fb2063ff8766252160f19df6f6fa4cf']
]
async function exercise(session) {
  const cache = session.getCache('pager'), always = Filters.always()
  const keys = cache.keyPager(always,2), seen = []
  for (let i=0;i<4;i++) { const page=await keys.next(); assert.equal(page.length,2); seen.push(...page) }
  assert.deepEqual(new Set(seen), new Set(['null','one','a','b','c','d','e','last']))
  assert.equal(seen.length,8)
  assert.deepEqual(await keys.next(),[])
  assert.deepEqual(await keys.next(),[])
  assert.equal((await keys.page(0)).length,2)
  for (const [order, expected] of [[new SafeComparator(),[null,1,2,2,2,3,4,43]],
    [new InverseComparator(),[43,4,3,2,2,2,1,null]]]) {
    for (const target of ['entryPager','valuePager']) {
      const pager=cache[target](always,3,order), rows=[]
      for (let i=0;i<3;i++) rows.push(...await pager.next())
      assert.deepEqual(rows.map(v=>target==='entryPager'?v.value:v),expected)
      assert.deepEqual(await pager.next(),[])
      assert.deepEqual((await pager.previous()).map(v=>target==='entryPager'?v.value:v),expected.slice(3,6))
      assert.deepEqual((await pager.page(0)).map(v=>target==='entryPager'?v.value:v),expected.slice(0,3))
    }
  }
  const id=session.getCache('identity'), p=id.keyPager(always,1)
  assert.deepEqual(new Set([...(await p.next()),...(await p.next())]),new Set([42,42n]))
  assert.deepEqual(await p.next(),[])
  const life=session.getCache('page-life'); await life.set('one',1)
  const old=life.keyPager(always,1); assert.deepEqual(await old.next(),['one'])
  await life.truncate(); await assert.rejects(old.next(),/generation/)
  assert.deepEqual(await old.page(0),[])
  await life.release(); await assert.rejects(old.page(0),/inactive|released/)
  const fresh=session.getCache('page-life'); await fresh.set('two',2)
  const retired=fresh.keyPager(always,1); assert.deepEqual(await retired.next(),['two'])
  await fresh.destroy(); await assert.rejects(retired.next(),/inactive|released/)
}
async function recovery(port) {
  const link=await relay(port)
  let session
  try {
    session=await Session.connect({transport:'extend',format:'pof',plaintext:true,
      address:'127.0.0.1:'+link.port,reconnect:true})
    const cache=session.getCache('pager'), pages=cache.keyPager(Filters.always(),2)
    assert.equal((await pages.next()).length,2)
    const held=link.hold(), cancel=new AbortController()
    const pending=assert.rejects(pages.next(cancel.signal), error=>error===cancel.signal.reason)
    await held; cancel.abort(); await pending
    await assert.rejects(pages.next())
    assert.equal((await pages.page(0)).length,2)
    // A new peer never continues a previous member-cookie sequence implicitly.
    link.interrupt()
    await assert.rejects(pages.next())
    assert.equal((await pages.page(0)).length,2)
  } finally { await session?.close(); await link.close() }
}
async function run(classes,[version,env,digest]) {
  assert.ok(process.env[env], 'Set '+env)
  const jar=resolve(process.env[env]), fixtures=join(__dirname,'paging')
  assert.equal(createHash('sha256').update(readFileSync(jar)).digest('hex'),digest)
  const java=join(process.env.JAVA_HOME,'bin/java')
  execFileSync(join(process.env.JAVA_HOME,'bin/javac'),['-proc:none','-cp',jar,'-d',classes,
    join(fixtures,'PagePeer.java'),join(fixtures,'PageClient.java')],{stdio:'inherit',timeout:30000})
  const [proxy,cluster]=await ports()
  const common=['-Xmx384m','-Djava.net.preferIPv4Stack=true','-Dcoherence.localhost=127.0.0.1',
    '-Dcoherence.wka=127.0.0.1','-Dcoherence.cluster=js-pages-'+randomUUID(),'-Dcoherence.clusterport='+cluster,
    '-Dcoherence.serializer=pof','-Dproof.port='+proxy,'-cp',[classes,fixtures,jar].join(delimiter)]
  const peer=spawn(java,['-Dcoherence.cacheconfig=server.xml',...common,'sample.PagePeer'],
    {stdio:['pipe','pipe','inherit'],timeout:90000,killSignal:'SIGKILL'})
  const closed=once(peer,'close'), lines=createInterface({input:peer.stdout})[Symbol.asyncIterator]()
  let session
  try {
    assert.equal((await lines.next()).value,'READY')
    execFileSync(java,['-Dcoherence.cacheconfig=page-client.xml',...common,'sample.PageClient'],{stdio:'inherit',timeout:30000})
    session=await Session.connect({transport:'extend',format:'pof',plaintext:true,address:'127.0.0.1:'+proxy})
    await exercise(session)
    await recovery(proxy)
    await session.close(); peer.stdin.end('verify\n')
    assert.equal((await lines.next()).value,'VERIFIED'); assert.deepEqual(await closed,[0,null])
    console.log('PASS native pages',process.version,version,digest,'Java remote comparison and storage readback, peer',peer.pid,'exit0')
  } finally { await session?.close(); peer.stdin.end(); await closed }
}
const classes=mkdtempSync(join(tmpdir(),'js-extend-pages-'))
;(async()=>{for(const profile of profiles) await run(classes,profile)})()
.catch(error=>{console.error(error);process.exitCode=1}).finally(()=>rmSync(classes,{recursive:true,force:true}))
