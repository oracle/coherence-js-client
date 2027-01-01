/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { once } = require('node:events')
const { createServer, connect } = require('node:net')

// Connections are established sequentially. The most recent pair belongs
// to the child just created. Never inspect or change its payload.
async function relay (port) {
  const sockets = new Set()
  let latest
  const server = createServer(client => {
    const target = connect(port, '127.0.0.1')
    latest = target
    for (const socket of [client, target]) {
      sockets.add(socket)
      socket.on('error', () => socket.destroy())
      socket.on('close', () => {
        sockets.delete(socket)
        client.destroy()
        target.destroy()
      })
    }
    client.pipe(target).pipe(client)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: server.address().port,
    interrupt () { latest.destroy() },
    hold () {
      const target = latest
      target.unpipe()
      target.pause()
      return once(target, 'readable', { signal: AbortSignal.timeout(5000) })
    },
    async close () {
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(resolve))
    }
  }
}

module.exports = { relay }
