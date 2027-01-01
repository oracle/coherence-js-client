/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

const { createSocket } = require('node:dgram')
const { once } = require('node:events')
const { createServer } = require('node:net')

// Keep both TCP and UDP reservations while selecting distinct proxy and
// cluster ports. Only a collision during selection can request a new port.
exports.ports = async function ports (first = 0, count = 2) {
  const reservations = []
  try {
    const result = []
    for (let i = 0; i < 16; ++i) {
      const tcp = createServer()
      tcp.listen(i === 0 ? first : 0, '127.0.0.1')
      try {
        await once(tcp, 'listening')
        reservations.push(tcp)
        const { port } = tcp.address()
        const udp = createSocket('udp4')
        reservations.push(udp)
        udp.bind(port, '127.0.0.1')
        await once(udp, 'listening')
        result.push(port)
        if (result.length === count) return result
      } catch (err) {
        if (err.code !== 'EADDRINUSE') throw err
      }
    }
    throw new Error('Insufficient free TCP/UDP loopback ports')
  } finally {
    await Promise.all(reservations.map(s => new Promise(done => s.close(done))))
  }
}
