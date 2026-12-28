/**
 * Build the folder a customer gets.
 *
 * The result is one folder, `release\Islamiya1\`, that can be zipped, copied to
 * a USB stick and unpacked anywhere — no installer, no administrator rights, no
 * services. Inside it:
 *
 *   app\            the built server and web app, with its production modules
 *   launcher\       this program's own code, plus the setup and status pages
 *   runtime\        node.exe, so nothing has to be installed on the PC
 *   pgsql\          the PostgreSQL 17 binaries
 *   tools\          the shortcut helpers (startup, other PCs)
 *   docs\           the Arabic guide
 *
 *   node scripts/make-release.mjs
 *   node scripts/make-release.mjs --no-zip
 *
 * Run `npm run sync` (and `npm run fetch:node`, `npm run fetch:postgres`) first,
 * or pass --all to do the three of them here.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NODE_PINS, POSTGRES_PINS } from './lib/pins.mjs'
import { runNpm } from './lib/npm.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RELEASE_ROOT = join(ROOT, 'release')
const TARGET = join(RELEASE_ROOT, 'Islamiya1')

const all = process.argv.includes('--all')
const zip = !process.argv.includes('--no-zip')
const skipInstall = process.argv.includes('--skip-install')
const allowDirty = process.argv.includes('--allow-dirty')
const allowUnknown = process.argv.includes('--allow-unknown')
const allowUnpinnedPostgres = process.argv.includes('--allow-unpinned-postgres')
const skipSync = process.argv.includes('--skip-sync')

function step(name, run) {
  console.log(`\n== ${name}`)
  run()
}

/** The packaging repo's own commit, so a release names both halves. */
function packagingState() {
  try {
    const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
    return {
      commit: git(['rev-parse', 'HEAD']),
      branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
      dirty: git(['status', '--porcelain']) !== '',
    }
  } catch {
    return { commit: null, branch: null, dirty: null }
  }
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function refuse(what, expected, actual) {
  console.error(`${what} is not the pinned file.`)
  console.error(`  expected sha256 ${expected}`)
  console.error(`  actual   sha256 ${actual}`)
  process.exit(1)
}

function requireFile(path, hint) {
  if (!existsSync(path)) {
    console.error(`missing: ${path}`)
    console.error(hint)
    process.exit(1)
  }
}

// ---------------------------------------------------------------- the inputs

step('the app build', () => {
  // Copied every time, not only when it is missing: a leftover app\dist from an
  // older build is exactly how a release ships code that is not the app's.
  if (!skipSync) {
    // --app-repo and --build belong to sync-app, so they are passed through.
    const forwarded = []
    for (const flag of ['--app-repo', '--build']) {
      const index = process.argv.indexOf(flag)
      if (index === -1) continue
      if (flag === '--build') {
        forwarded.push(flag)
        continue
      }
      const value = process.argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        console.error('--app-repo needs a value: the folder of the shaheen-cold-storage clone.')
        console.error('Example: npm run make:release -- --app-repo ..\\shaheen-cold-storage')
        process.exit(2)
      }
      forwarded.push(flag, value)
    }
    try {
      execFileSync(process.execPath, [join(ROOT, 'scripts', 'sync-app.mjs'), ...forwarded], { stdio: 'inherit' })
    } catch {
      // sync-app has already said what is wrong (no app repo, or no build in it).
      console.error('\nThe app build could not be copied. Fix that, or pass --skip-sync if app/ is already the build you mean.')
      process.exit(1)
    }
  } else {
    console.warn('--skip-sync: shipping whatever is in app/ without copying it from the app repo')
  }
  requireFile(join(ROOT, 'app', 'dist', 'server.js'), 'Run `npm run sync` in this repo.')
  requireFile(join(ROOT, 'app', 'dist-web', 'index.html'), 'Run `npm run build:web` in the app repo, then `npm run sync`.')

  // What the app reads off disk but does not compile. `tsc` leaves .sql files and
  // fonts behind, so a release built without them starts, gets as far as the
  // tables, and fails on `scandir app\dist\db\migrations` — which is a failure
  // nobody can do anything with on the PC it happens on. Refused here instead.
  const migrations = existsSync(join(ROOT, 'app', 'dist', 'db', 'migrations'))
    ? readdirSync(join(ROOT, 'app', 'dist', 'db', 'migrations')).filter((name) => name.endsWith('.sql')).length
    : 0
  if (migrations === 0) {
    console.error('app/dist/db/migrations is missing or empty: the migration runner reads it at start-up.')
    console.error('Run `npm run sync` (it copies src/db/migrations/*.sql from the app repo), then this again.')
    process.exit(1)
  }
  requireFile(
    join(ROOT, 'app', 'web', 'public', 'fonts', 'cairo.css'),
    'Run `npm run sync` (it copies web/public/fonts from the app repo): without it permits and reports print in the system Arabic face.',
  )
  console.log(`runtime files: ${migrations} migrations, Cairo faces present`)
})

step('the Node runtime', () => {
  if (!existsSync(join(ROOT, 'vendor', 'node.exe')) || all) {
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'fetch-node.mjs')], { stdio: 'inherit' })
  }
  requireFile(join(ROOT, 'vendor', 'node.exe'), 'Run `npm run fetch:node`.')
})

step('the PostgreSQL binaries', () => {
  if (!existsSync(join(ROOT, 'vendor', 'pgsql', 'bin')) || all) {
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'fetch-postgres.mjs')], { stdio: 'inherit' })
  }
  const pgCtl = ['pg_ctl.exe', 'pg_ctl'].map((name) => join(ROOT, 'vendor', 'pgsql', 'bin', name)).find((file) => existsSync(file))
  if (pgCtl === undefined) {
    console.error('missing: vendor/pgsql/bin/pg_ctl')
    console.error('Run `npm run fetch:postgres`.')
    process.exit(1)
  }
})

step('the app tree is one identifiable commit', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'app', 'APP-BUILD.json'), 'utf8'))
  if (manifest.commit === null || manifest.commit === undefined) {
    if (!allowUnknown) {
      console.error('The app build does not come from a commit (app/APP-BUILD.json has no commit).')
      console.error('Build the app from a git clone, or pass --allow-unknown if you know what you are shipping.')
      process.exit(1)
    }
    console.warn('building from an app tree that is not a commit (--allow-unknown)')
  }
  if (manifest.uncommittedChanges === true && !allowDirty) {
    console.error(`The app tree had uncommitted changes when it was copied (${manifest.appRepo}).`)
    console.error('A release has to be reproducible: commit them, or pass --allow-dirty to ship them anyway.')
    process.exit(1)
  }
  console.log(`app commit ${manifest.commit ?? 'unknown'}${manifest.uncommittedChanges ? ' (WITH UNCOMMITTED CHANGES)' : ''}`)
})

step('the binaries are the pinned ones', () => {
  // Compared against the constants in scripts/lib/pins.mjs, never against the
  // records the fetch scripts wrote: a record can be edited, a pin cannot.
  const nodeHash = sha256File(join(ROOT, 'vendor', 'node.exe'))
  if (nodeHash !== NODE_PINS.exeSha256) refuse('vendor/node.exe', NODE_PINS.exeSha256, nodeHash)
  console.log(`node ${NODE_PINS.version}: sha256 matches the pin`)

  requireFile(join(ROOT, 'vendor', 'pgsql', 'PGSQL-SOURCE.json'), 'Run `npm run fetch:postgres`.')
  const record = JSON.parse(readFileSync(join(ROOT, 'vendor', 'pgsql', 'PGSQL-SOURCE.json'), 'utf8'))

  if (record.pinned === true) {
    if (record.zipSha256 !== POSTGRES_PINS.zipSha256) {
      refuse('the recorded PostgreSQL zip', POSTGRES_PINS.zipSha256, String(record.zipSha256))
    }
    for (const [relative, expected] of Object.entries(POSTGRES_PINS.binaries)) {
      const file = join(ROOT, 'vendor', 'pgsql', relative)
      if (!existsSync(file)) {
        console.error(`missing: vendor/pgsql/${relative}`)
        console.error('Run `npm run fetch:postgres` again.')
        process.exit(1)
      }
      const actual = sha256File(file)
      if (actual !== expected) refuse(`vendor/pgsql/${relative}`, expected, actual)
    }
    console.log(`postgres ${POSTGRES_PINS.version}: ${Object.keys(POSTGRES_PINS.binaries).length} binaries match the pins`)
  } else {
    const note = `these PostgreSQL binaries were copied from ${record.from}, not from the pinned zip`
    if (!allowUnpinnedPostgres) {
      console.error(`The PostgreSQL binaries are not pinned: ${note}.`)
      console.error('Run `npm run fetch:postgres` without --from to get the published zip, or pass')
      console.error('--allow-unpinned-postgres to ship these anyway (RELEASE.json will say so).')
      process.exit(1)
    }
    console.warn(`shipping unpinned PostgreSQL: ${note}`)
    // Still: the files must be the ones that were recorded, so a swap after the
    // copy is caught even on this path.
    for (const [relative, expected] of Object.entries(record.binaries ?? {})) {
      const actual = sha256File(join(ROOT, 'vendor', 'pgsql', relative))
      if (actual !== expected) refuse(`vendor/pgsql/${relative}`, expected, actual)
    }
  }
})

step("the app's production modules", () => {
  // The sync copies the app's build, not its modules: dist imports fastify, pg,
  // argon2 and the rest at run time, so a release without them starts and dies.
  if (skipInstall && existsSync(join(ROOT, 'app', 'node_modules'))) {
    console.log('kept app/node_modules (--skip-install)')
  } else {
    // `ci` and not `install`: the app repo's lockfile decides the versions, so a
    // release built in March runs what was tested in December. runNpm runs the
    // CLI through node, because a bare execFileSync of npm.cmd is EINVAL on
    // Windows since Node 18.20.
    runNpm(['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: join(ROOT, 'app') })
  }

  const modules = join(ROOT, 'app', 'node_modules')
  const installed = existsSync(modules) ? readdirSync(modules).filter((name) => !name.startsWith('.')).length : 0
  if (installed === 0) {
    console.error('app/node_modules is missing or empty: the release would start and then fail on a missing module.')
    console.error('Check that the app repo has a package-lock.json, then run this again without --skip-install.')
    process.exit(1)
  }
  for (const needed of ['fastify', 'pg', 'argon2']) {
    if (!existsSync(join(modules, needed))) {
      console.error(`app/node_modules is missing ${needed}: the release would start and then fail.`)
      process.exit(1)
    }
  }
  const declared = Object.keys(JSON.parse(readFileSync(join(ROOT, 'app', 'package.json'), 'utf8')).dependencies ?? {}).length
  const commit = JSON.parse(readFileSync(join(ROOT, 'app', 'APP-BUILD.json'), 'utf8')).commit
  console.log(
    `app/node_modules: ${installed} packages installed, ${declared} declared by the app, ` +
      `fastify/pg/argon2 present — app commit ${commit ?? 'unknown'}`,
  )
})

step('assembling release/Islamiya1', () => {
  rmSync(TARGET, { recursive: true, force: true })
  mkdirSync(TARGET, { recursive: true })

  const copy = (from, to) => {
    if (!existsSync(from)) {
      console.warn(`skipped (missing): ${from}`)
      return
    }
    cpSync(from, join(TARGET, to), { recursive: true })
  }

  copy(join(ROOT, 'app'), 'app')
  copy(join(ROOT, 'launcher'), 'launcher')
  copy(join(ROOT, 'docs'), 'docs')
  copy(join(ROOT, 'vendor', 'node.exe'), join('runtime', 'node.exe'))
  copy(join(ROOT, 'vendor', 'LICENSE'), join('runtime', 'LICENSE'))
  copy(join(ROOT, 'vendor', 'pgsql'), 'pgsql')

  mkdirSync(join(TARGET, 'tools'), { recursive: true })
  // The one folder that may be put on a share: a shortcut and the helper that
  // puts it on a desktop. No app, no config, no data, nothing to leak.
  mkdirSync(join(TARGET, 'share'), { recursive: true })
  copy(join(ROOT, 'win', 'Client-Shortcut.vbs'), join('share', 'Client-Shortcut.vbs'))
  for (const file of ['Add-Autostart.vbs', 'Remove-Autostart.vbs', 'Client-Shortcut.vbs']) {
    copy(join(ROOT, 'win', file), join('tools', file))
  }
  for (const file of ['Start-Islamiya1.vbs', 'Stop-Islamiya1.vbs']) {
    copy(join(ROOT, 'win', file), file)
  }
  copy(join(ROOT, 'docs', 'START-HERE.html'), 'START-HERE.html')

  const pgsqlRecord = JSON.parse(readFileSync(join(ROOT, 'vendor', 'pgsql', 'PGSQL-SOURCE.json'), 'utf8'))
  const appBuild = JSON.parse(readFileSync(join(ROOT, 'app', 'APP-BUILD.json'), 'utf8'))
  const appPackage = JSON.parse(readFileSync(join(ROOT, 'app', 'package.json'), 'utf8'))
  const packaging = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

  // What this release is made of, file by file. The point is that somebody
  // holding the zip can say "these bytes are those bytes" without trusting the
  // folder it came from, and that two builds of the same commit can be compared.
  const checksums = {}
  for (const relative of [
    'app/APP-BUILD.json',
    'app/dist/server.js',
    'app/dist-web/index.html',
    'runtime/node.exe',
    'pgsql/bin/pg_ctl.exe',
    'pgsql/bin/initdb.exe',
  ]) {
    const file = join(TARGET, relative)
    if (existsSync(file)) checksums[relative] = createHash('sha256').update(readFileSync(file)).digest('hex')
  }

  // The runtime that ships has to be the one the app was written for.
  let nodeVersion = null
  if (process.platform === 'win32') {
    nodeVersion = execFileSync(join(TARGET, 'runtime', 'node.exe'), ['-v'], { encoding: 'utf8' }).trim()
    if (!nodeVersion.startsWith('v22.')) {
      console.error(`runtime/node.exe is ${nodeVersion}; the app needs Node 22.`)
      process.exit(1)
    }
  }

  const release = {
    builtAt: new Date().toISOString(),
    app: {
      version: appPackage.version,
      commit: appBuild.commit,
      branch: appBuild.branch ?? null,
      uncommittedChanges: appBuild.uncommittedChanges,
      copiedAt: appBuild.copiedAt,
      dependenciesDeclared: appBuild.dependenciesDeclared ?? null,
      // The files read off disk rather than compiled: the migrations and the
      // print fonts. Counted here, so a release that lost them says so itself.
      runtimeAssets: appBuild.runtimeAssets ?? null,
      packagesInstalled: existsSync(join(TARGET, 'app', 'node_modules'))
        ? readdirSync(join(TARGET, 'app', 'node_modules')).filter((name) => !name.startsWith('.')).length
        : 0,
    },
    packaging: { version: packaging.version, ...packagingState() },
    runtime: { node: nodeVersion ?? 'not checked (built on a non-Windows machine)', nodeExeBytes: readFileSync(join(ROOT, 'vendor', 'node.exe')).length },
    postgres: { version: pgsqlRecord.version, major: pgsqlRecord.major },
    // The pins this release was built against, so a shipped binary can be traced
    // to the published artefact it came from and not only to a folder.
    pins: {
      node: { version: NODE_PINS.version, zipSha256: NODE_PINS.zipSha256, exeSha256: NODE_PINS.exeSha256 },
      postgres: {
        version: POSTGRES_PINS.version,
        major: POSTGRES_PINS.major,
        url: POSTGRES_PINS.url,
        zipSha256: POSTGRES_PINS.zipSha256,
        pinned: pgsqlRecord.pinned === true,
        source: pgsqlRecord.source,
        from: pgsqlRecord.from,
        binaries: pgsqlRecord.pinned === true ? POSTGRES_PINS.binaries : pgsqlRecord.binaries,
      },
    },
    checksums,
  }
  writeFileSync(join(TARGET, 'RELEASE.json'), JSON.stringify(release, null, 2) + '\n')
  writeFileSync(
    join(TARGET, 'CHECKSUMS.txt'),
    Object.entries(checksums)
      .map(([file, hash]) => `${hash}  ${file}`)
      .join('\n') + '\n',
  )
})

step('the release has its production modules', () => {
  // The copy is what ships, so the copy is what is checked: app/node_modules
  // being right says nothing about what made it into release\Islamiya1\app.
  const modules = join(TARGET, 'app', 'node_modules')
  const installed = existsSync(modules) ? readdirSync(modules).filter((name) => !name.startsWith('.')).length : 0
  if (installed === 0) {
    console.error('release/Islamiya1/app/node_modules is missing or empty: this release would start and then fail.')
    process.exit(1)
  }
  for (const needed of ['fastify', 'pg', 'argon2']) {
    if (!existsSync(join(modules, needed))) {
      console.error(`release/Islamiya1/app/node_modules is missing ${needed}: this release would fail on the first request.`)
      process.exit(1)
    }
  }
  console.log(`release/Islamiya1/app/node_modules: ${installed} packages, with fastify, pg and argon2 present`)
})

step('the release has the files the app reads off disk', () => {
  // Checked on the copy, not on app/: what ships is what matters, and the two can
  // differ the moment somebody assembles a release from an older app/ folder.
  const shipped = join(TARGET, 'app', 'dist', 'db', 'migrations')
  const migrations = existsSync(shipped) ? readdirSync(shipped).filter((name) => name.endsWith('.sql')).length : 0
  if (migrations === 0) {
    console.error('release/Islamiya1/app/dist/db/migrations is missing or empty.')
    console.error('The first start would stop at "تحديث الجداول" with ENOENT scandir. Run `npm run sync`, then this again.')
    process.exit(1)
  }
  const fonts = join(TARGET, 'app', 'web', 'public', 'fonts')
  const faces = existsSync(fonts) ? readdirSync(fonts).filter((name) => name.endsWith('.woff2')).length : 0
  if (faces === 0) {
    console.error('release/Islamiya1/app/web/public/fonts has no Cairo faces: printing would fall back to the system font.')
    console.error('Run `npm run sync`, then this again.')
    process.exit(1)
  }
  console.log(`release/Islamiya1: ${migrations} migrations, ${faces} font files`)
})

step('what was copied is what was pinned', () => {
  const shippedNode = sha256File(join(TARGET, 'runtime', 'node.exe'))
  if (shippedNode !== NODE_PINS.exeSha256) refuse('runtime/node.exe in the release', NODE_PINS.exeSha256, shippedNode)

  const record = JSON.parse(readFileSync(join(ROOT, 'vendor', 'pgsql', 'PGSQL-SOURCE.json'), 'utf8'))
  const expected = record.pinned === true ? POSTGRES_PINS.binaries : (record.binaries ?? {})
  for (const [relative, hash] of Object.entries(expected)) {
    const shipped = sha256File(join(TARGET, 'pgsql', relative))
    if (shipped !== hash) refuse(`pgsql/${relative} in the release`, hash, shipped)
  }
  console.log('the release binaries are the pinned ones')
})

// --------------------------------------------------------------------- the zip

if (zip) {
  step('zipping', () => {
    const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
    const name = `Islamiya1-${version}-win64.zip`
    const out = join(RELEASE_ROOT, name)
    rmSync(out, { force: true })
    if (process.platform === 'win32') {
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Compress-Archive -Path '${TARGET}' -DestinationPath '${out}' -CompressionLevel Optimal`,
        ],
        { stdio: 'inherit' },
      )
    } else {
      // Building the Windows zip on Linux/macOS is only for a dry run of this
      // script; the release that ships is built on Windows.
      execFileSync('zip', ['-qr', out, 'Islamiya1'], { cwd: RELEASE_ROOT, stdio: 'inherit' })
    }
    console.log(`\nready: ${out}`)
  })
}

console.log(`\nfolder: ${TARGET}`)
