/**
 * Fetch the Node runtime that travels with the program.
 *
 * The client installs nothing, so Node cannot be "already there": `runtime\
 * node.exe` sits inside the folder and the launcher runs it. The official
 * Windows zip is used rather than the installer.
 *
 * Both hashes are pinned here and checked on every run, not only on the first:
 * a `vendor/node.exe` that somebody replaced — a different build, a corrupted
 * copy, a newer minor that the app was not written for — is refused with both
 * hashes printed, instead of being packed into a release.
 *
 *   node scripts/fetch-node.mjs
 *   node scripts/fetch-node.mjs --version v22.24.0   (only if the pins are updated too)
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { download, extractZip, sha256 } from './lib/download.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const VENDOR = join(ROOT, 'vendor')
const EXE = join(VENDOR, 'node.exe')
const RECORD = join(VENDOR, 'node.json')

/**
 * The pins. The zip hash is the one nodejs.org publishes in SHASUMS256.txt for
 * this release; the exe hash is the node.exe inside that zip, so the two agree
 * and either one alone would catch a swapped file.
 */
const PINS = {
  version: 'v22.24.0',
  zipSha256: '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366',
  exeSha256: 'f691be7921d1e32d13307f3ed4ef16958d2ea36b69586c5a51043cbd220ca825',
}

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1]
}

const version = arg('version', PINS.version)
if (version !== PINS.version) {
  console.error(`This script pins ${PINS.version}; ${version} has no hash to check against.`)
  console.error('Change PINS (both hashes) before fetching another version.')
  process.exit(1)
}

function refuse(what, expected, actual) {
  console.error(`${what} does not match its pin.`)
  console.error(`  expected sha256 ${expected}`)
  console.error(`  actual   sha256 ${actual}`)
  console.error('Refusing to use it. Delete the file and run this again to fetch a clean copy.')
  process.exit(1)
}

if (process.platform !== 'win32') {
  console.log('note: building on a non-Windows machine; the runtime fetched is the Windows one.')
}

mkdirSync(VENDOR, { recursive: true })

if (existsSync(EXE)) {
  const actual = await sha256(EXE)
  if (actual !== PINS.exeSha256) refuse('vendor/node.exe', PINS.exeSha256, actual)
  console.log('vendor/node.exe matches its pin')
} else {
  const zipName = `node-${version}-win-x64.zip`
  const zipPath = join(VENDOR, zipName)
  if (existsSync(zipPath)) {
    const actual = await sha256(zipPath)
    if (actual !== PINS.zipSha256) refuse(zipName, PINS.zipSha256, actual)
  } else {
    await download(`https://nodejs.org/dist/${version}/${zipName}`, zipPath)
    const actual = await sha256(zipPath)
    if (actual !== PINS.zipSha256) refuse(zipName, PINS.zipSha256, actual)
    console.log('zip sha256 verified against the pin')
  }

  const unpacked = join(VENDOR, 'node-unpacked')
  rmSync(unpacked, { recursive: true, force: true })
  extractZip(zipPath, unpacked)

  const folder = readdirSync(unpacked).find((name) => name.startsWith('node-'))
  const extracted = join(unpacked, folder, 'node.exe')
  const actual = await sha256(extracted)
  if (actual !== PINS.exeSha256) refuse('the node.exe inside the zip', PINS.exeSha256, actual)

  copyFileSync(extracted, EXE)
  const license = join(unpacked, folder, 'LICENSE')
  if (existsSync(license)) copyFileSync(license, join(VENDOR, 'LICENSE'))
  rmSync(unpacked, { recursive: true, force: true })
  rmSync(zipPath, { force: true })
  console.log('runtime unpacked and verified')
}

writeFileSync(
  RECORD,
  JSON.stringify({ version, zipSha256: PINS.zipSha256, exeSha256: PINS.exeSha256, fetchedAt: new Date().toISOString() }, null, 2) + '\n',
)

const size = readFileSync(EXE).length
console.log(`runtime ready: vendor/node.exe (${version}, ${(size / 1024 / 1024).toFixed(1)} MB, pin verified)`)
