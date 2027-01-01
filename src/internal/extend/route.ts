/*
 * Copyright (c) 2027, Oracle and/or its affiliates.
 *
 * Licensed under the Universal Permissive License v 1.0 as shown at
 * https://oss.oracle.com/licenses/upl.
 */

import { isIP } from 'node:net'
import { createSecureContext, type SecureContext } from 'node:tls'
import type { ExtendSessionOptions, ExtendTlsOptions } from '../../transport'
import { maxFrame } from './protocol'

export interface Endpoint {
  host: string
  port: number
  subport?: number
}

export interface Route {
  address: Endpoint
  cluster?: string
  service?: string
  tls?: { serverName: string, context: SecureContext }
  identity?: Buffer
  keyAssociation?: NonNullable<ExtendSessionOptions['keyAssociation']>
  reconnect: boolean
}

export function plainOptions (input: object, allowed: readonly string[]): void {
  if (!input || typeof input !== 'object') throw new TypeError('Expected Extend options')
  const prototype = Object.getPrototypeOf(input)
  if (prototype !== null && prototype !== Object.prototype) throw new TypeError('Expected plain Extend options')
  for (const key of Reflect.ownKeys(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key)
    if (typeof key !== 'string' || !allowed.includes(key) || !field || !('value' in field)) {
      throw new TypeError('Invalid Extend option')
    }
  }
}

function validHost (host: string): boolean {
  if (typeof host !== 'string' || !host.length || host.length > 253 || host.includes('%')) return false
  if (isIP(host)) return true
  const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
  return host.split('.').every(s => hostLabel.test(s)) && !/^[0-9.]+$/.test(host)
}

function pem (value?: string | Uint8Array): Buffer | undefined {
  if (value === undefined) return
  if (!(typeof value === 'string' || value instanceof Uint8Array) || !value.length) {
    throw new TypeError('Expected nonempty PEM data')
  }
  return Buffer.from(value)
}

function security (tls: ExtendTlsOptions) {
  plainOptions(tls, ['serverName', 'ca', 'cert', 'key'])
  const { serverName, ca, cert, key } = tls
  if (!validHost(serverName) || (cert === undefined) !== (key === undefined)) {
    throw new TypeError('Expected a TLS server name and paired client certificate and key')
  }
  try {
    const context = createSecureContext({ ca: pem(ca), cert: pem(cert), key: pem(key), minVersion: 'TLSv1.2' })
    return { serverName, context }
  } catch {
    throw new TypeError('Invalid Extend TLS configuration')
  }
}

function portNumber (n: number): boolean {
  return Number.isInteger(n) && n > 0 && n <= 65535
}

export function checked (endpoint: Endpoint, secure: boolean): Endpoint {
  const { host, port, subport } = endpoint
  if (!validHost(host) || !portNumber(port) || (subport !== undefined && (port === 65535 || !portNumber(subport)))) {
    throw new TypeError('Invalid Extend endpoint')
  }
  if (!secure && host !== '127.0.0.1' && host !== '::1') throw new TypeError('Plaintext Extend requires numeric loopback')
  return endpoint
}

export function label ({ host, port, subport }: Endpoint): string {
  return (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port + (subport ? '/' + subport : '')
}

function validName (name: string): boolean {
  if (!name || name.length > 255 || /[\s/\\?#\ud800-\udfff]/u.test(name)) return false
  return Array.from(name).every(ch => ch.charCodeAt(0) >= 32)
}

function serviceName (proxy?: string, scope?: string): string | undefined {
  if (proxy === undefined && scope === undefined) return
  const parts = typeof proxy === 'string' ? proxy.split(':') : []
  if (scope !== undefined) {
    if (typeof scope !== 'string' || parts.length !== 1) throw new TypeError('Expected an unscoped proxy name')
    parts.unshift(scope)
  }
  if (!parts.length || parts.length > 2 || !parts.every(validName)) throw new TypeError('Invalid Extend proxy')
  return parts.join(':')
}

function parse (address: string, subport?: number) {
  if (typeof address !== 'string') throw new TypeError('Expected an Extend address')
  const prefix = 'coherence:///'
  const discovery = address.startsWith(prefix)
  const [authority, cluster, ...rest] = discovery ? address.slice(prefix.length).split('/') : [address]
  if (discovery && (subport !== undefined || rest.length || !validName(cluster))) {
    throw new TypeError('Expected coherence:///host:port/cluster')
  }
  const match = /^(?:\[([^\]]+)\]|([^:]+)):([1-9]\d{0,4})$/.exec(authority)
  if (!match || (match[1] && isIP(match[1]) !== 6)) throw new TypeError('Expected an Extend host and port')
  return { host: match[1] || match[2], port: Number(match[3]), subport: discovery ? 3 : subport, cluster }
}

export function route (options: ExtendSessionOptions): Route {
  const { address, subport, proxy, scope, reconnect = false, identityToken, keyAssociation } = options
  if (keyAssociation !== undefined && typeof keyAssociation !== 'function') throw new TypeError('Expected a key association function')
  const { cluster, ...endpoint } = parse(address, subport)
  const service = serviceName(proxy, scope)
  if (cluster && !service) throw new TypeError('Extend discovery requires a proxy name')
  if (typeof reconnect !== 'boolean') throw new TypeError('Expected a boolean reconnect setting')
  if (options.tls === undefined) {
    if (options.plaintext !== true || 'identityToken' in options) throw new TypeError('Expected explicit plaintext or TLS')
    return { address: checked(endpoint, false), cluster, service, keyAssociation, reconnect }
  }
  if ('plaintext' in options) throw new TypeError('Choose either plaintext or TLS')
  const tls = security(options.tls)
  if (identityToken !== undefined &&
      (!(identityToken instanceof Uint8Array) || !identityToken.length || identityToken.length > maxFrame / 2)) {
    throw new TypeError('Invalid Extend identity token')
  }
  return { address: checked(endpoint, true), cluster, service, keyAssociation, reconnect, tls,
    identity: identityToken && Buffer.from(identityToken) }
}
