/*
 * Copyright (c) 2026, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { execFileSync } = require('node:child_process')
const { version } = require('../../package.json')
const { Participant } = require('./participant')
const { fault, requireArg } = require('./values')

const timeout = 15000
const fixture = { revision: '1.1.0', sha256: 'dfff94c06b9dc453cb5e7ffbdc80435aeb95841a749d1aa83bb58c6ebdda3c19' }
const operations = ['hello', 'put', 'get', 'remove', 'query', 'subscribe', 'unsubscribe', 'events',
  'nearGet', 'snapshot', 'interrupt', 'resume', 'close']

function options ([host, port, cache, format, role, ...extra]) {
  if (!host || !/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535 ||
      !/^(pof|java)-s4-[a-zA-Z0-9_-]+$/.test(cache) || extra.length ||
      !['json', 'pof'].includes(format) || !['writer', 'reader', 'subscriber'].includes(role)) {
    throw new Error('Expected HOST PORT CACHE json|pof writer|reader|subscriber')
  }
  return { address: host + ':' + port, cache, role, format }
}

function hello ({ format, role }, { contractVersion, protocol }) {
  if (contractVersion !== 1 || protocol !== 'v0') throw fault('UNSUPPORTED', 'Expected contract 1 and protocol v0')
  const git = process.platform === 'win32' ? String.raw`C:\Program Files\Git\cmd\git.exe` : '/usr/bin/git'
  const revision = execFileSync(git, ['rev-parse', 'HEAD'], { cwd: __dirname, encoding: 'utf8', timeout: 3000 }).trim()
  const accountV1Edit = format === 'pof'
  return { contractVersion, protocol, format, role, client: { name: 'js', version, revision }, fixture,
    node: process.version, capabilities: {
      protocols: ['v0'], formats: ['json', 'pof'], view: true, nearCache: true, events: true, interrupt: true,
      accountV1Edit, previousPresence: 'unavailable', rawWireEvidence: false, ackUidAvailable: false,
      barriers: [], operations: accountV1Edit ? [...operations, 'editAccountV1'] : operations
    } }
}

async function deadline (ms, operation) {
  requireArg(Number.isInteger(ms) && ms >= 1 && ms <= 120000, 'Invalid deadlineMs')
  const start = performance.now()
  let timer
  const expired = fault('TIMEOUT', 'Command deadline exceeded')
  try {
    const result = await Promise.race([new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(expired), ms)
    }), operation()])
    if (performance.now() - start >= ms) throw expired
    return result
  } finally {
    clearTimeout(timer)
  }
}

async function dispatch (line, execute) {
  const start = performance.now()
  const request = JSON.parse(line)
  const id = request?.id
  if (typeof id !== 'string' || !id) throw new Error('Expected request ID')
  const { op, args, deadlineMs = timeout } = request
  const send = data => new Promise(resolve => {
    const ms = Math.floor(performance.now() - start)
    process.stdout.write(JSON.stringify({ id, ms, ...data }) + '\n', resolve)
  })
  try {
    requireArg(typeof op === 'string' && args && !Array.isArray(args) && typeof args === 'object', 'Expected op and args')
    const result = await deadline(deadlineMs, () => execute(op, args))
    await send({ ok: true, result })
    return op === 'close'
  } catch (error) {
    const codes = ['INVALID_REQUEST', 'UNSUPPORTED', 'INTERRUPTED', 'TIMEOUT', 'CLOSED', 'CURSOR_EXPIRED']
    const mapped = error.code === 4 ? 'TIMEOUT' : error.code
    const code = codes.includes(mapped) ? mapped : 'RPC'
    const phase = typeof op === 'string' ? op : 'request'
    await send({ ok: false, error: { code, message: error.message, phase } })
    if (code === 'TIMEOUT' || (op === 'close' && code !== 'INVALID_REQUEST')) throw error
    return false
  }
}

async function run (config) {
  let peer
  const execute = (op, args) => {
    if (op === 'hello') {
      requireArg(!peer, 'Already initialized')
      const result = hello(config, args)
      peer = new Participant(config, timeout)
      return result
    }
    requireArg(peer, 'Expected hello first')
    return peer.execute(op, args)
  }
  // Read at most one chunk ahead. A slow operation must not queue another
  // unbounded set of commands while the coordinator waits for its terminal.
  let pending = ''
  try {
    for await (const chunk of process.stdin.setEncoding('utf8')) {
      pending += chunk
      let boundary
      while ((boundary = pending.indexOf('\n')) >= 0) {
        if (await dispatch(pending.slice(0, boundary), execute)) return
        pending = pending.slice(boundary + 1)
      }
      if (pending.length > 1024 * 1024) throw new Error('Command exceeds 1 MiB')
    }
    if (pending && await dispatch(pending, execute)) return
    await deadline(timeout, () => peer?.close())
  } catch (error) {
    // A timed-out mutation may still settle. Retire this role before exit.
    await deadline(1500, () => peer?.session.close()).catch(() => {})
    await deadline(1500, () => peer?.editor?.close()).catch(() => {})
    throw error
  }
}

if (require.main === module) {
  Promise.resolve().then(() => run(options(process.argv.slice(2)))).then(() => process.exit(0), error => {
    console.error(error.message)
    process.exit(1)
  })
}
