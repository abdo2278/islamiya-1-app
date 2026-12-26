/**
 * Network helpers: which address the other PCs should use, whether a port is
 * free, and waiting for a URL to answer.
 */
import { createServer } from 'node:net'
import { networkInterfaces } from 'node:os'

/** True when nothing is listening on the port on the given host. */
export function isPortFree(port, host = '0.0.0.0') {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.once('listening', () => server.close(() => resolve(true)))
    server.listen({ port, host, exclusive: true })
  })
}

/** The first free port at or after `start`, so a busy port is never a dead end. */
export async function findFreePort(start, host = '0.0.0.0', tries = 20) {
  for (let port = start; port < start + tries; port += 1) {
    if (await isPortFree(port, host)) return port
  }
  throw new Error(`no free port in ${start}-${start + tries - 1}`)
}

/**
 * The address the other PCs on the workshop network can reach.
 *
 * Private ranges first (that is the workshop LAN), then anything else that is
 * not loopback. Virtual adapters of VPN clients and Hyper-V also show up here;
 * the status page prints every address so a wrong pick is visible and fixable.
 */
export function lanAddresses() {
  const found = []
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      found.push({ name, address: entry.address })
    }
  }
  const score = (address) => {
    if (address.startsWith('192.168.')) return 0
    if (address.startsWith('10.')) return 1
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2
    if (address.startsWith('169.254.')) return 9
    return 5
  }
  return found.sort((a, b) => score(a.address) - score(b.address))
}

/** Waits until the URL answers at all, or the timeout passes. */
export async function waitForUrl(url, timeoutMs = 90_000, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) })
      if (response.ok) return true
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return false
}
