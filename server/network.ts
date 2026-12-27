import dns from 'node:dns/promises'
import type { LookupAddress } from 'node:dns'
import { BlockList, isIP } from 'node:net'
import { Agent } from 'undici'
import { PublicError } from './persistence.ts'

const privateAddresses = new BlockList()
privateAddresses.addSubnet('10.0.0.0', 8)
privateAddresses.addSubnet('100.64.0.0', 10)
privateAddresses.addSubnet('127.0.0.0', 8)
privateAddresses.addSubnet('172.16.0.0', 12)
privateAddresses.addSubnet('192.168.0.0', 16)
privateAddresses.addAddress('::1', 'ipv6')
privateAddresses.addSubnet('fc00::', 7, 'ipv6')

const deniedAddresses = new BlockList()
deniedAddresses.addSubnet('0.0.0.0', 8)
deniedAddresses.addSubnet('169.254.0.0', 16)
deniedAddresses.addSubnet('192.0.0.0', 24)
deniedAddresses.addSubnet('192.0.2.0', 24)
deniedAddresses.addSubnet('192.88.99.0', 24)
deniedAddresses.addSubnet('198.18.0.0', 15)
deniedAddresses.addSubnet('198.51.100.0', 24)
deniedAddresses.addSubnet('203.0.113.0', 24)
deniedAddresses.addSubnet('224.0.0.0', 3)
deniedAddresses.addAddress('100.100.100.200') // Alibaba Cloud metadata
deniedAddresses.addAddress('168.63.129.16') // Azure platform services
deniedAddresses.addSubnet('fd00:ec2::', 32, 'ipv6') // AWS link-local services
deniedAddresses.addAddress('fd20:ce::254', 'ipv6') // Google Cloud metadata
deniedAddresses.addSubnet('2001::', 23, 'ipv6') // IETF assignments, including Teredo
deniedAddresses.addSubnet('2001:db8::', 32, 'ipv6')
deniedAddresses.addSubnet('2002::', 16, 'ipv6') // 6to4
deniedAddresses.addSubnet('3fff::', 20, 'ipv6')

const globalIPv6 = new BlockList()
globalIPv6.addSubnet('2000::', 3, 'ipv6')

const mappedIPv6 = new BlockList()
mappedIPv6.addSubnet('::ffff:0:0', 96, 'ipv6')

// Special-purpose ranges which the explicitly configured transport may still use.
const nonPublicAddresses = new BlockList()
nonPublicAddresses.addSubnet('192.31.196.0', 24)
nonPublicAddresses.addSubnet('192.52.193.0', 24)
nonPublicAddresses.addSubnet('192.175.48.0', 24)
nonPublicAddresses.addSubnet('2620:4f:8000::', 48, 'ipv6')
nonPublicAddresses.addSubnet('3ffe::', 16, 'ipv6')

const metadataHosts = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
])

function admitsAddress(address: string, family: number, protocol: string): boolean {
  if (family === 0 || family !== isIP(address) || address.includes('%')) return false
  if (family === 6 && mappedIPv6.check(address, 'ipv6')) return false
  const type = family === 4 ? 'ipv4' : 'ipv6'
  if (deniedAddresses.check(address, type)) return false
  if (privateAddresses.check(address, type)) return true
  return protocol === 'https:' && (family === 4 || globalIPv6.check(address, type))
}

function hostnameOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '')
}

function admitsPublicAddress(address: string, family: number): boolean {
  const type = family === 4 ? 'ipv4' : 'ipv6'
  return admitsAddress(address, family, 'https:')
    && !privateAddresses.check(address, type) && !nonPublicAddresses.check(address, type)
}

function parseDestination(input: string, allowQuery: boolean, publicOnly = false): URL {
  const invalid = () => new TypeError('Invalid destination URL.')
  const authority = /^https?:\/\/([^/?#]+)/i.exec(input)?.[1]
  if (
    !authority || authority.includes('@') || authority.endsWith(':') ||
    /[\s\\\x00-\x1f\x7f#]/.test(input) || /%(?![\da-f]{2})/i.test(input) ||
    (!allowQuery && input.includes('?'))
  ) {
    throw invalid()
  }

  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw invalid()
  }
  const hostname = hostnameOf(url)
  const family = isIP(hostname)
  if (family) {
    const allowed = publicOnly
      ? admitsPublicAddress(hostname, family) && (family !== 4 || authority.split(':')[0] === hostname)
      : admitsAddress(hostname, family, url.protocol)
    if (!allowed) {
      throw new TypeError('Destination address is not allowed.')
    }
  } else {
    const name = hostname.replace(/\.$/, '')
    const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
    if (name.length > 253 || !name.split('.').every(part => label.test(part))) throw invalid()
    if (metadataHosts.has(name)) throw new TypeError('Destination address is not allowed.')
    if (publicOnly && (!name.includes('.') || /(?:^|\.)(?:localhost|local|lan|home|internal|intranet|corp|test|invalid|example|onion|arpa|ts\.net)$/.test(name))) {
      throw new TypeError('Destination address is not allowed.')
    }
  }
  return url
}

export function validateDestination(url: string): URL {
  return parseDestination(url, false)
}

export function validatePublicDestination(url: string): URL {
  return parseDestination(url, true, true)
}

function aborted(): DOMException {
  return new DOMException('Destination request was aborted.', 'AbortError')
}

async function resolveAddresses(url: URL, signal: AbortSignal, publicOnly = false): Promise<LookupAddress[]> {
  if (signal.aborted) throw aborted()
  const hostname = hostnameOf(url)
  const family = isIP(hostname)
  if (family) return [{ address: hostname, family }]

  let onAbort: () => void = () => {}
  const abort = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(aborted())
    signal.addEventListener('abort', onAbort, { once: true })
  })

  let addresses: LookupAddress[]
  try {
    addresses = await Promise.race([
      dns.lookup(hostname, { all: true, order: 'ipv4first' }),
      abort,
    ])
  } catch {
    if (signal.aborted) throw aborted()
    throw new TypeError('Destination name could not be resolved.')
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
  if (addresses.length === 0 || !addresses.every(({ address, family }) => {
    return publicOnly ? admitsPublicAddress(address, family) : admitsAddress(address, family, url.protocol)
  })) {
    if (publicOnly) throw new PublicError('Destination address is not allowed.')
    throw new TypeError('Destination address is not allowed.')
  }
  return addresses
}

function pinnedAgent(addresses: LookupAddress[], limits: Pick<Agent.Options, 'maxHeaderSize' | 'maxResponseSize'> = {}): Agent {
  return new Agent({
    ...limits,
    autoSelectFamily: true,
    connect: {
      rejectUnauthorized: true,
      lookup(_hostname, options, callback) {
        // Keep the original authority and TLS server name; only the socket's DNS answers change.
        if (options.all) {
          callback(null, addresses)
        } else {
          const { address, family } = addresses[0]
          callback(null, address, family)
        }
      },
    },
  })
}

export async function publicHttpFetch(url: URL, signal: AbortSignal): Promise<Response> {
  url = validatePublicDestination(url.href)
  const addresses = await resolveAddresses(url, signal, true)
  const dispatcher = pinnedAgent(addresses, { maxHeaderSize: 16 * 1024, maxResponseSize: 2 * 1024 * 1024 })
  const options: RequestInit & { dispatcher: Agent } = {
    dispatcher,
    signal,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'manual',
    headers: {
      accept: 'text/html, text/plain, text/markdown, application/xhtml+xml;q=0.9',
      'accept-encoding': 'gzip, deflate, br',
    },
  }
  try {
    return await fetch(url, options)
  } finally {
    // The caller consumes or cancels the body before making another request.
    void dispatcher.close().catch(() => {})
  }
}

export function destinationFetch(base: string, publicOnly = false): typeof fetch {
  const origin = parseDestination(base, false, publicOnly).origin

  return async (input, init) => {
    // SDK requests can use paths and queries that differ from the configured base.
    const inputUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = parseDestination(inputUrl, true, publicOnly)
    if (url.origin !== origin) throw new TypeError('Destination origin does not match configuration.')

    let request: Request
    try {
      request = new Request(input, init)
    } catch {
      throw new TypeError('Invalid destination request.')
    }
    const { signal, headers } = request
    for (const header of ['cookie', 'cookie2', 'host', 'proxy-authorization', 'referer']) {
      headers.delete(header)
    }

    const addresses = await resolveAddresses(url, signal, publicOnly)
    const dispatcher = pinnedAgent(addresses)
    const options: RequestInit & { dispatcher: Agent } = {
      dispatcher,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
    }

    try {
      return await fetch(request, options)
    } catch {
      if (signal.aborted) throw aborted()
      throw new TypeError('Destination request failed.')
    } finally {
      // Let streamed responses finish without waiting for their bodies before returning headers.
      void dispatcher.close().catch(() => {})
    }
  }
}
