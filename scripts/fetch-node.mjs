/**
 * Fetch the Node runtime that travels with the program.
 *
 * The client installs nothing, so Node cannot be "already there": `runtime\
 * node.exe` sits inside the folder and the launcher runs it. The official
 * Windows zip is used rather than the installer, and its published SHA-256 is
 * checked before the file is trusted.
 *
 *   node scripts/fetch-node.mjs                 (latest v22 line pinned below)
 *   node scripts/fetch-node.mjs --version v22.24.0
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { download, extractZip, sha256 } from './lib/download.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const VENDOR = join(ROOT, 'vendor')

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1]
}

// Pinned on purpose: a release built today and a release built next month should
// ship the same runtime unless somebody changes this line.
const VERSION = arg('version', 'v22.24.0')

if (process.platform !== 'win32') {
  console.log('note: building on a non-Windows machine; the runtime fetched is the Windows one.')
}

const zipName = `node-${VERSION}-win-x64.zip`
const zipPath = join(VENDOR, zipName)

if (!existsSync(join(VENDOR, 'node.exe'))) {
  await download(`https://nodejs.org/dist/${VERSION}/${zipName}`, zipPath)

  const sums = await fetch(`https://nodejs.org/dist/${VERSION}/SHASUMS256.txt`).then((r) => r.text())
  const line = sums.split('\n').find((row) => row.endsWith(zipName))
  if (line === undefined) throw new Error(`${zipName} is not in SHASUMS256.txt`)
  const expected = line.split(/\s+/)[0]
  const actual = await sha256(zipPath)
  if (actual !== expected) throw new Error(`${zipName} is corrupt: sha256 ${actual}, expected ${expected}`)
  console.log('sha256 verified')

  const unpacked = join(VENDOR, 'node-unpacked')
  rmSync(unpacked, { recursive: true, force: true })
  extractZip(zipPath, unpacked)

  const folder = readdirSync(unpacked).find((name) => name.startsWith('node-'))
  mkdirSync(VENDOR, { recursive: true })
  copyFileSync(join(unpacked, folder, 'node.exe'), join(VENDOR, 'node.exe'))
  for (const extra of ['LICENSE', 'node_modules']) {
    const from = join(unpacked, folder, extra)
    if (existsSync(from)) cpSync(from, join(VENDOR, extra), { recursive: true })
  }
  rmSync(unpacked, { recursive: true, force: true })
  rmSync(zipPath, { force: true })
}

const size = readFileSync(join(VENDOR, 'node.exe')).length
console.log(`runtime ready: vendor/node.exe (${VERSION}, ${(size / 1024 / 1024).toFixed(1)} MB)`)
