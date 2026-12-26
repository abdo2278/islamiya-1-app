/**
 * Fetch the PostgreSQL that travels with the program.
 *
 * These are the portable Windows binaries from postgresql.org's own Windows
 * build (the zip the EDB page links): no installer, no service, no administrator
 * rights. They are unpacked to `pgsql\` beside the launcher, and the launcher
 * creates its own cluster in `data\`.
 *
 *   node scripts/fetch-postgres.mjs                     (the URL pinned below)
 *   node scripts/fetch-postgres.mjs --from F:\pgsql     (copy an existing install)
 *
 * `--from` is for a machine that already has portable PostgreSQL 17: it copies
 * the binaries it has instead of downloading 390 MB again. It copies `bin`,
 * `lib` and `share` only — never a `data` folder, which belongs to whichever
 * cluster it was.
 */
import { cpSync, existsSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { download, extractZip } from './lib/download.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const VENDOR = join(ROOT, 'vendor')
const TARGET = join(VENDOR, 'pgsql')

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : process.argv[index + 1]
}

// 17 is not a preference: the backup job refuses to run when pg_dump's major
// version differs from the server's, and the app is written against 17.
const URL = arg(
  'url',
  'https://get.enterprisedb.com/postgresql/postgresql-17.12-1-windows-x64-binaries.zip',
)

const from = arg('from', null)

function hasBinaries(dir) {
  return existsSync(join(dir, 'bin', 'initdb.exe')) && existsSync(join(dir, 'bin', 'pg_ctl.exe'))
}

if (hasBinaries(TARGET)) {
  console.log('already present: vendor/pgsql')
} else if (from !== null) {
  if (!hasBinaries(from)) {
    console.error(`${from} does not look like a PostgreSQL folder (no bin\\initdb.exe).`)
    process.exit(1)
  }
  console.log(`copying the PostgreSQL binaries from ${from}`)
  rmSync(TARGET, { recursive: true, force: true })
  for (const part of ['bin', 'lib', 'share']) {
    if (existsSync(join(from, part))) cpSync(join(from, part), join(TARGET, part), { recursive: true })
  }
} else {
  const zipPath = join(VENDOR, 'postgresql-win-x64.zip')
  await download(URL, zipPath)
  const unpacked = join(VENDOR, 'postgres-unpacked')
  rmSync(unpacked, { recursive: true, force: true })
  console.log('unpacking (this takes a few minutes)')
  extractZip(zipPath, unpacked)
  rmSync(TARGET, { recursive: true, force: true })
  cpSync(join(unpacked, 'pgsql'), TARGET, { recursive: true })
  rmSync(unpacked, { recursive: true, force: true })
  rmSync(zipPath, { force: true })
}

if (!hasBinaries(TARGET)) {
  console.error('the PostgreSQL binaries are still missing after unpacking.')
  process.exit(1)
}

const version = (await import('node:child_process')).execFileSync(join(TARGET, 'bin', 'postgres.exe'), ['--version'], {
  encoding: 'utf8',
}).trim()
console.log(`postgres ready: vendor/pgsql (${version})`)
