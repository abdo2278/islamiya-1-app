/**
 * Downloading and unpacking the two big things a release needs.
 *
 * They are not committed: 60 MB of Node and 390 MB of PostgreSQL in git would
 * make every clone a download of the same binaries again. They are fetched once
 * into `vendor/` and reused.
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

export async function download(url, destination, { log = console.log } = {}) {
  if (existsSync(destination)) {
    log(`already downloaded: ${destination}`)
    return destination
  }
  log(`downloading ${url}`)
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok || response.body === null) {
    throw new Error(`${url} answered ${response.status}`)
  }
  mkdirSync(join(destination, '..'), { recursive: true })
  const temporary = `${destination}.part`
  await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary))
  renameSync(temporary, destination)
  log(`saved ${destination}`)
  return destination
}

export function sha256(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })
}

/** Unpacks a .zip with what Windows and Linux already have. */
export function extractZip(zipPath, destination) {
  mkdirSync(destination, { recursive: true })
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${destination}' -Force`,
      ],
      { stdio: 'inherit' },
    )
    return
  }
  execFileSync('unzip', ['-q', '-o', zipPath, '-d', destination], { stdio: 'inherit' })
}
