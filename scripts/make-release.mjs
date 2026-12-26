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
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RELEASE_ROOT = join(ROOT, 'release')
const TARGET = join(RELEASE_ROOT, 'Islamiya1')

const all = process.argv.includes('--all')
const zip = !process.argv.includes('--no-zip')
const skipInstall = process.argv.includes('--skip-install')

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

function step(name, run) {
  console.log(`\n== ${name}`)
  run()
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
  if (!existsSync(join(ROOT, 'app', 'dist', 'server.js')) || all) {
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'sync-app.mjs')], { stdio: 'inherit' })
  }
  requireFile(join(ROOT, 'app', 'dist', 'server.js'), 'Run `npm run sync` in this repo.')
  requireFile(join(ROOT, 'app', 'dist-web', 'index.html'), 'Run `npm run build:web` in the app repo, then `npm run sync`.')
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
  requireFile(join(ROOT, 'vendor', 'pgsql', 'bin', 'pg_ctl.exe'), 'Run `npm run fetch:postgres`.')
})

step("the app's production modules", () => {
  if (skipInstall && existsSync(join(ROOT, 'app', 'node_modules'))) {
    console.log('kept app/node_modules')
    return
  }
  // `ci` and not `install`: the lockfile in the app repo decides the versions, so
  // a release built in March runs what was tested in December.
  execFileSync(npm, ['ci', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: join(ROOT, 'app'),
    stdio: 'inherit',
  })
})

// ------------------------------------------------------------------ the folder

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
  for (const file of ['Add-Autostart.vbs', 'Remove-Autostart.vbs', 'Client-Shortcut.vbs']) {
    copy(join(ROOT, 'win', file), join('tools', file))
  }
  for (const file of ['Start-Islamiya1.vbs', 'Stop-Islamiya1.vbs']) {
    copy(join(ROOT, 'win', file), file)
  }
  copy(join(ROOT, 'docs', 'START-HERE.html'), 'START-HERE.html')

  const appBuild = JSON.parse(readFileSync(join(ROOT, 'app', 'APP-BUILD.json'), 'utf8'))
  const appPackage = JSON.parse(readFileSync(join(ROOT, 'app', 'package.json'), 'utf8'))
  writeFileSync(
    join(TARGET, 'RELEASE.json'),
    JSON.stringify(
      {
        builtAt: new Date().toISOString(),
        app: { version: appPackage.version, commit: appBuild.commit, uncommittedChanges: appBuild.uncommittedChanges },
        packaging: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version,
        nodeExeBytes: readFileSync(join(ROOT, 'vendor', 'node.exe')).length,
        postgres: '17 (portable binaries from postgresql.org)',
      },
      null,
      2,
    ) + '\n',
  )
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
