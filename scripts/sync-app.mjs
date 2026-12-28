/**
 * Copy the built app out of its own repository.
 *
 * The app code lives in `shaheen-cold-storage` and nowhere else: this repo holds
 * the packaging and a copy of the *build output*, never a second copy of the
 * source. Two things keep them from drifting:
 *
 *   - the copy is made by this script, from a commit that is named in
 *     `app/APP-BUILD.json`, so a release zip can always be traced to the code
 *     that produced it;
 *   - the folder is deleted before it is copied, so a file removed in the app
 *     repo cannot survive here as a leftover.
 *
 *   node scripts/sync-app.mjs --app-repo ../shaheen-cold-storage
 *   node scripts/sync-app.mjs --app-repo ../shaheen-cold-storage --build
 *
 * `--build` runs the app's own `npm run build` and `npm run build:web` first,
 * which is what a person forgets to do before packing.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { runNpm } from './lib/npm.mjs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  // `--app-repo` on its own, or followed by another flag, is a typo rather than
  // a request to look somewhere else: say which flag needs what, instead of
  // resolving an undefined path and then reporting the folder as missing.
  if (value === undefined || value.startsWith('--')) {
    console.error(`--${name} needs a value.`)
    console.error('Example: npm run sync -- --app-repo ..\\shaheen-cold-storage')
    process.exit(2)
  }
  return value
}

const appRepo = resolve(arg('app-repo', process.env.SHAHEEN_APP_REPO ?? join(ROOT, '..', 'shaheen-cold-storage')))
const build = process.argv.includes('--build')

if (!existsSync(join(appRepo, 'package.json'))) {
  console.error(`No app repository at ${appRepo}.`)
  console.error('Pass --app-repo <path to shaheen-cold-storage>, or set SHAHEEN_APP_REPO.')
  process.exit(1)
}

if (build) {
  for (const script of ['build', 'build:web']) {
    console.log(`app repo: npm run ${script}`)
    runNpm(['run', script], { cwd: appRepo })
  }
}

for (const [what, path] of [
  ['the server build', join(appRepo, 'dist', 'server.js')],
  ['the web build', join(appRepo, 'dist-web', 'index.html')],
]) {
  if (!existsSync(path)) {
    console.error(`${what} is missing (${path}).`)
    console.error('Run `npm run build` and `npm run build:web` in the app repo, or pass --build.')
    process.exit(1)
  }
}

function git(args) {
  try {
    return execFileSync('git', args, { cwd: appRepo, encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

const commit = git(['rev-parse', 'HEAD'])
const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
const dirty = (git(['status', '--porcelain']) ?? '') !== ''

const target = join(ROOT, 'app')
rmSync(target, { recursive: true, force: true })
mkdirSync(target, { recursive: true })

for (const entry of ['dist', 'dist-web', 'package.json', 'package-lock.json']) {
  const from = join(appRepo, entry)
  if (!existsSync(from)) {
    console.warn(`skipped (not in the app repo): ${entry}`)
    continue
  }
  cpSync(from, join(target, entry), { recursive: true })
}

/**
 * The files the built app reads off disk, which the compiler does not produce.
 *
 * `tsc` copies TypeScript and nothing else, so a `.sql` file beside the source
 * does not exist in `dist`. The migration runner reads `dist/db/migrations/*.sql`
 * (beside itself) and the print code reads the Cairo faces from
 * `dist/lib/../../web/public/fonts`. On a dev machine neither shows: `npm run
 * migrate` runs through tsx against `src`, and the checkout has `web/public`.
 * A release packed without them starts, gets as far as the tables, and dies on a
 * scandir — which is exactly what happened on the first Windows PC. So they are
 * copied here every time, and their absence stops the copy instead of shipping.
 */
const RUNTIME_ASSETS = [
  {
    what: 'migration files',
    from: join(appRepo, 'src', 'db', 'migrations'),
    to: join(target, 'dist', 'db', 'migrations'),
    keep: (name) => name.endsWith('.sql'),
    because: 'the migration runner reads app/dist/db/migrations/*.sql',
  },
  {
    what: 'Cairo font files',
    from: join(appRepo, 'web', 'public', 'fonts'),
    to: join(target, 'web', 'public', 'fonts'),
    keep: (name) => name.endsWith('.css') || name.endsWith('.woff2'),
    because: 'the print code reads web/public/fonts from beside dist',
  },
]

const runtimeAssets = {}
for (const asset of RUNTIME_ASSETS) {
  const names = existsSync(asset.from) ? readdirSync(asset.from).filter(asset.keep).sort() : []
  if (names.length === 0) {
    console.error(`No ${asset.what} in the app repo (${asset.from}).`)
    console.error(`${asset.because}, so a release without them starts and then fails.`)
    console.error('Check that the app repo is the one you meant and that the files are committed.')
    process.exit(1)
  }
  mkdirSync(asset.to, { recursive: true })
  for (const name of names) cpSync(join(asset.from, name), join(asset.to, name))
  const relative = join('app', asset.to.slice(target.length + 1)).replaceAll('\\', '/')
  runtimeAssets[relative] = names.length
  console.log(`copied ${names.length} ${asset.what} into ${relative}`)
}

const appPackage = JSON.parse(readFileSync(join(appRepo, 'package.json'), 'utf8'))
const manifest = {
  copiedAt: new Date().toISOString(),
  appRepo,
  branch,
  commit,
  uncommittedChanges: dirty,
  // What this build says it needs, so a release can be compared with the app it
  // claims to come from without opening the lockfile.
  appVersion: appPackage.version,
  dependenciesDeclared: Object.keys(appPackage.dependencies ?? {}).length,
  node: process.version,
  // What the build reads off disk but does not compile, with how many files of
  // each. A release that lost them can be told apart from one that has them
  // without opening the tree.
  runtimeAssets,
}
writeFileSync(join(target, 'APP-BUILD.json'), JSON.stringify(manifest, null, 2) + '\n')

const version = appPackage.version
console.log(`copied the app build into app/ (version ${version}, commit ${commit ?? 'unknown'}${dirty ? ', WITH UNCOMMITTED CHANGES' : ''})`)
if (dirty) {
  console.warn('The app repo has uncommitted changes: this release cannot be traced to a commit.')
}
