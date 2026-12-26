/**
 * Fetch the PostgreSQL that travels with the program.
 *
 * These are the portable Windows binaries from postgresql.org's own Windows
 * build (the zip the EDB page links): no installer, no service, no administrator
 * rights. They are unpacked to `pgsql\` beside the launcher, and the launcher
 * creates its own cluster in `data\`.
 *
 *   node scripts/fetch-postgres.mjs
 *   node scripts/fetch-postgres.mjs --from F:\pgsql
 *
 * The zip's SHA-256 is pinned (EDB publishes it beside the file) and checked on
 * every download, not just the first. `--from` copies the binaries of an
 * existing portable install instead of downloading 390 MB again, but it has to
 * prove two things: the binaries answer `--version` with major 17, and they are
 * recorded with their own hashes so a release built from them says so.
 *
 * Either way the result is written to `vendor/pgsql/PGSQL-SOURCE.json`, and
 * `make-release` refuses a folder that disagrees with that record.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { download, extractZip, sha256 } from './lib/download.mjs'
import { POSTGRES_PINS } from './lib/pins.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const VENDOR = join(ROOT, 'vendor')
const TARGET = join(VENDOR, 'pgsql')
const RECORD = join(TARGET, 'PGSQL-SOURCE.json')

// The pins live in scripts/lib/pins.mjs, where make-release reads the same ones.
const PINS = POSTGRES_PINS

/** The files a release ships and a restore depends on. */
const KEY_BINARIES = ['postgres', 'initdb', 'pg_ctl', 'psql', 'pg_dump']

const EXT = process.platform === 'win32' ? '.exe' : ''

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    console.error(`--${name} needs a value.`)
    console.error('Example: npm run fetch:postgres -- --from F:\\pgsql')
    process.exit(2)
  }
  return value
}

const from = arg('from', null)

function refuse(what, expected, actual) {
  console.error(`${what} does not match its pin.`)
  console.error(`  expected sha256 ${expected}`)
  console.error(`  actual   sha256 ${actual}`)
  console.error('Refusing to use it.')
  process.exit(1)
}

function hasBinaries(dir) {
  return existsSync(join(dir, 'bin', `initdb${EXT}`)) && existsSync(join(dir, 'bin', `pg_ctl${EXT}`))
}

/** Asks the binaries themselves what they are. */
function versionOf(dir) {
  const output = execFileSync(join(dir, 'bin', `postgres${EXT}`), ['--version'], { encoding: 'utf8' }).trim()
  const match = /(\d+)\.(\d+)/.exec(output)
  if (match === null) throw new Error(`could not read a version out of "${output}"`)
  return { short: match[0], text: output, major: Number(match[1]) }
}

async function binaryHashes(dir) {
  const hashes = {}
  for (const name of KEY_BINARIES) {
    const file = join(dir, 'bin', `${name}${EXT}`)
    if (existsSync(file)) hashes[`bin/${name}${EXT}`] = await sha256(file)
  }
  return hashes
}

if (hasBinaries(TARGET) && existsSync(RECORD)) {
  console.log('already present: vendor/pgsql (run make-release to check it against its record)')
} else if (from !== null) {
  if (!hasBinaries(from)) {
    console.error(`${from} does not look like a PostgreSQL folder (no bin\\initdb).`)
    process.exit(1)
  }
  const version = versionOf(from)
  if (version.major !== PINS.major) {
    console.error(`${from} is ${version.text}; this program needs PostgreSQL ${PINS.major}.`)
    console.error('The backup job refuses a pg_dump whose major differs from the server, so the two must match.')
    process.exit(1)
  }
  console.log(`copying the PostgreSQL binaries from ${from} (${version.text})`)
  rmSync(TARGET, { recursive: true, force: true })
  for (const part of ['bin', 'lib', 'share']) {
    if (existsSync(join(from, part))) cpSync(join(from, part), join(TARGET, part), { recursive: true })
  }
  writeFileSync(
    RECORD,
    JSON.stringify(
      {
        source: 'from',
        from: resolve(from),
        url: null,
        zipSha256: null,
        pinned: false,
        version: version.short,
        versionText: version.text,
        major: version.major,
        binaries: await binaryHashes(TARGET),
        recordedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
  )
  console.log('recorded: these binaries are NOT from the pinned zip (make-release will say so)')
} else {
  const zipPath = join(VENDOR, `postgresql-${PINS.version}-windows-x64-binaries.zip`)
  if (existsSync(zipPath)) {
    const actual = await sha256(zipPath)
    if (actual !== PINS.zipSha256) refuse(zipPath, PINS.zipSha256, actual)
  } else {
    await download(PINS.url, zipPath)
    const actual = await sha256(zipPath)
    if (actual !== PINS.zipSha256) refuse(zipPath, PINS.zipSha256, actual)
    console.log('zip sha256 verified against the pin')
  }

  const unpacked = join(VENDOR, 'postgres-unpacked')
  rmSync(unpacked, { recursive: true, force: true })
  console.log('unpacking (this takes a few minutes)')
  extractZip(zipPath, unpacked)
  rmSync(TARGET, { recursive: true, force: true })
  const root = existsSync(join(unpacked, 'pgsql')) ? join(unpacked, 'pgsql') : unpacked
  if (!hasBinaries(root)) {
    console.error(`the zip did not contain a pgsql folder with bin\\initdb (found: ${readdirSync(unpacked).join(', ')})`)
    process.exit(1)
  }
  cpSync(root, TARGET, { recursive: true })
  rmSync(unpacked, { recursive: true, force: true })
  rmSync(zipPath, { force: true })

  const version = versionOf(TARGET)
  if (version.major !== PINS.major) {
    console.error(`the zip contained ${version.text}; this program needs PostgreSQL ${PINS.major}.`)
    process.exit(1)
  }

  // The zip hash proves the download; these prove the files that will ship are
  // the ones inside it, so a stray copy dropped into bin\ cannot ride along.
  for (const [relative, expected] of Object.entries(PINS.binaries)) {
    const file = join(TARGET, relative)
    if (!existsSync(file)) {
      console.error(`the zip did not contain ${relative}.`)
      process.exit(1)
    }
    const actual = await sha256(file)
    if (actual !== expected) refuse(`pgsql/${relative}`, expected, actual)
  }
  console.log(`all ${Object.keys(PINS.binaries).length} pinned binaries verified`)
  writeFileSync(
    RECORD,
    JSON.stringify(
      {
        source: 'download',
        from: null,
        url: PINS.url,
        zipSha256: PINS.zipSha256,
        pinned: true,
        version: version.short,
        versionText: version.text,
        major: version.major,
        binaries: await binaryHashes(TARGET),
        recordedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
  )
}

if (!hasBinaries(TARGET)) {
  console.error('the PostgreSQL binaries are still missing after unpacking.')
  process.exit(1)
}

// The record sits inside pgsql\, so it travels with the binaries into the
// release and the release can name the exact files it ships.
const record = JSON.parse(readFileSync(RECORD, 'utf8'))
console.log(`postgres ready: vendor/pgsql (${record.version}, ${record.pinned ? 'pinned zip' : 'copied from ' + record.from})`)
