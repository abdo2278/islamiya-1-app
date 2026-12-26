/**
 * Islamiya 1 — the launcher.
 *
 * One process, no window, no terminal. It is what `Start-Islamiya1.vbs` starts
 * and what the Windows Startup entry starts at login. It does, in order:
 *
 *   1. first run only: a setup page in the browser (port, admin account, backup
 *      folder), then everything below happens by itself;
 *   2. create the database cluster inside `data\` if it is not there yet;
 *   3. start PostgreSQL, on the loopback address and on its own port;
 *   4. create the two roles and the database, run the migrations and the grants;
 *   5. create the admin account on a first run;
 *   6. start the API, wait until it answers, start the web server in front of it;
 *   7. write the shortcut the other PCs use, and open the app.
 *
 * It then stays in the background and keeps the API alive: if the API dies it is
 * started again, and if it keeps dying the status page says so instead of the
 * workshop finding a blank screen.
 *
 * `Stop-Islamiya1.vbs` asks this process to stop, which stops the API and then
 * PostgreSQL with `-m fast`: open transactions roll back and the data files are
 * flushed, so the next start needs no recovery pass.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkPassword, ensureAdmin } from './lib/admin.mjs'
import { controlPortPath, readConfig, writeConfig } from './lib/config.mjs'
import { createControlServer } from './lib/control.mjs'
import { makeLogger } from './lib/log.mjs'
import { findFreePort, lanAddresses, waitForUrl } from './lib/net.mjs'
import {
  binariesPresent,
  connectionString,
  ensureRolesAndDatabase,
  initCluster,
  pgBinaries,
  startCluster,
  stopCluster,
} from './lib/postgres.mjs'
import { run, stopTree, tailOf } from './lib/proc.mjs'
import { createWebServer } from './lib/web.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PATHS = {
  root: ROOT,
  app: join(ROOT, 'app'),
  web: join(ROOT, 'app', 'dist-web'),
  data: join(ROOT, 'data'),
  logs: join(ROOT, 'logs'),
  run: join(ROOT, 'run'),
  client: join(ROOT, 'client'),
  share: join(ROOT, 'share'),
  config: join(ROOT, 'config', 'shaheen.json'),
  apiLog: join(ROOT, 'logs', 'api.log'),
  postgresLog: join(ROOT, 'logs', 'postgres.log'),
}

const log = makeLogger(PATHS.logs)

/** What the status page reads. One object, updated in place. */
const state = {
  mode: 'starting', // starting | setup | working | running | stopping | error
  stateText: 'بيبدأ…',
  stateClass: 'wait',
  error: null,
  appUrl: '',
  lanUrls: [],
  clientFile: '',
  pgPort: 0,
  dataDir: PATHS.data,
  backupDir: '',
  configFile: PATHS.config,
  logTail: '',
  logFile: log.file,
  apiLogFile: PATHS.apiLog,
  controlPort: 0,
}

let config = null
let controlServer = null
let webServer = null
let apiChild = null
let stopping = false
/** True when this run started PostgreSQL, so a failed start can put it back. */
let startedPostgres = false
/** Off while a process is being stopped on purpose, so nothing respawns it. */
let supervisionEnabled = true
let restartingApi = false
let apiRestarts = []

function setState(mode, stateText, stateClass) {
  state.mode = mode
  state.stateText = stateText
  state.stateClass = stateClass
}

function fail(message) {
  log.error(message)
  state.error = message
  setState('error', 'واقف بسبب خطأ', 'bad')
  openBrowser(controlUrl())
}

// ---------------------------------------------------------------- environment

/** The variables the app reads. Written once here, never in a .env file. */
function apiEnv() {
  const db = config.database
  const binaries = pgBinaries(ROOT)
  return {
    ...process.env,
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(config.app.apiPort),
    DATABASE_URL: connectionString({
      user: 'shaheen_app',
      password: db.appPassword,
      port: db.port,
      database: db.database,
    }),
    DATABASE_OWNER_URL: connectionString({
      user: 'shaheen_owner',
      password: db.ownerPassword,
      port: db.port,
      database: db.database,
    }),
    RESTORE_ADMIN_URL: connectionString({
      user: 'shaheen_owner',
      password: db.ownerPassword,
      port: db.port,
      database: 'postgres',
    }),
    JWT_SECRET: config.secrets.jwt,
    PRINT_TOKEN_SECRET: config.secrets.print,
    // The workshop talks plain HTTP on its own network: a Secure cookie would
    // never be sent back, and every session would end at the first refresh.
    COOKIE_SECURE: 'false',
    LOG_LEVEL: 'info',
    UPLOAD_DIR: join(ROOT, 'var', 'uploads'),
    BACKUP_DIR: join(ROOT, 'var', 'backups'),
    ...(config.backup.copyDir ? { BACKUP_COPY_DIR: config.backup.copyDir } : {}),
    PG_DUMP_PATH: binaries.pgDump,
    PSQL_PATH: binaries.psql,
    ...(chromeBinary() === null ? {} : { CHROME_BIN: chromeBinary() }),
  }
}

/**
 * The Chromium that prints the permits and the reports.
 *
 * Edge is on every Windows 10 and 11 machine, so the office never has to install
 * Chrome for this. Set explicitly rather than left to the app's own search, so
 * the answer is in the log when printing is the thing that broke.
 */
function chromeBinary() {
  const candidates =
    process.platform === 'win32'
      ? [
          join(process.env['PROGRAMFILES'] ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          join(process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          join(process.env['PROGRAMFILES'] ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(process.env['LOCALAPPDATA'] ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge']
  return candidates.find((candidate) => candidate !== '' && existsSync(candidate)) ?? null
}

// ------------------------------------------------------------------ processes

function openBrowser(url) {
  if (url === '') return
  const child =
    process.platform === 'win32'
      ? spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, detached: true, stdio: 'ignore' })
      : spawn('xdg-open', [url], { detached: true, stdio: 'ignore' })
  // A machine where the opener is missing (a bare server, a stripped Windows)
  // must not take the launcher down: the address is in the log either way.
  child.on('error', () => log.warn(`could not open a browser for ${url}`))
  child.unref()
}

function controlUrl() {
  return `http://127.0.0.1:${state.controlPort}/status`
}

/** Runs one of the app's built scripts (migrate, grants, create-admin). */
async function runAppScript(script, args = []) {
  const file = join(PATHS.app, 'dist', script)
  if (!existsSync(file)) throw new Error(`${script} is missing from the build (app\\dist\\${script})`)
  const result = await run(process.execPath, [file, ...args], {
    cwd: ROOT,
    env: apiEnv(),
    logFile: log.file,
    timeoutMs: 600_000,
  })
  if (result.code !== 0) throw new Error(`${script} failed:\n${tailOf(result.output)}`)
  return result.output
}

function startApi() {
  if (!existsSync(join(PATHS.app, 'dist', 'server.js'))) {
    throw new Error('the API build is missing (app\\dist\\server.js). Run npm run build in the app repo, then npm run make:release here.')
  }
  // Off until the program is actually up: a crash during the start is a failed
  // start, and the boot sequence's own teardown is what handles it. Respawning
  // there would hide the failure behind a loop.
  supervisionEnabled = false
  log.info(`starting the API on 127.0.0.1:${config.app.apiPort}`)
  const child = spawn(process.execPath, [join(PATHS.app, 'dist', 'server.js')], {
    cwd: ROOT,
    env: apiEnv(),
    windowsHide: true,
    // Its own process group on POSIX, so stopping it can take the print browser
    // and pg_dump children with it instead of leaving them behind.
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const write = (chunk) => {
    try {
      appendFileSync(PATHS.apiLog, chunk)
    } catch {
      // The API matters more than its log.
    }
  }
  child.stdout.on('data', write)
  child.stderr.on('data', write)
  child.on('exit', (code) => {
    apiChild = null
    if (stopping || restartingApi || !supervisionEnabled) return
    log.error(`the API stopped (exit ${code})`)
    superviseApi()
  })
  apiChild = child
}

/**
 * Puts the API back when it dies, and gives up loudly instead of looping.
 *
 * Five restarts in ten minutes is not a hiccup, it is a broken install: the
 * status page says so, with the tail of the API's own log, rather than the
 * workshop watching a page that never loads.
 */
function superviseApi() {
  const now = Date.now()
  apiRestarts = apiRestarts.filter((time) => now - time < 10 * 60_000)
  if (apiRestarts.length >= 5) {
    fail('البرنامج وقف خمس مرات ورا بعض. افتح السجل وشوف آخر سطور api.log.')
    return
  }
  apiRestarts.push(now)
  setTimeout(() => {
    // Re-checked when the timer fires, not when it was set. A restart pressed in
    // the three seconds in between has already started a new API, and starting
    // another one here would leave two running with only one of them tracked.
    if (stopping || restartingApi || !supervisionEnabled || apiChild !== null) return
    try {
      startApi()
    } catch (error) {
      fail(error.message)
    }
  }, 3000)
}

async function restartApi() {
  restartingApi = true
  supervisionEnabled = false
  await stopTree(apiChild, { log })
  apiChild = null
  restartingApi = false
  startApi()
  const up = await waitForUrl(`http://127.0.0.1:${config.app.apiPort}/health`, 60_000)
  if (!up) fail('البرنامج مش بيرد بعد إعادة التشغيل. شوف api.log.')
  else supervisionEnabled = true
}

// -------------------------------------------------------------------- the run

function ensureFolders() {
  for (const dir of [PATHS.data, PATHS.logs, PATHS.run, PATHS.client, PATHS.share, join(ROOT, 'var', 'uploads'), join(ROOT, 'var', 'backups')]) {
    mkdirSync(dir, { recursive: true })
  }
}

function checkPackage() {
  const problems = []
  if (!binariesPresent(ROOT)) problems.push('مجلد pgsql\\bin ناقص (ملفات PostgreSQL)')
  if (!existsSync(join(PATHS.app, 'dist', 'server.js'))) problems.push('مجلد app\\dist ناقص (بناء السيرفر)')
  if (!existsSync(join(PATHS.web, 'index.html'))) problems.push('مجلد app\\dist-web ناقص (بناء الواجهة)')
  if (problems.length > 0) {
    throw new Error('النسخة ناقصة ملفات:\n- ' + problems.join('\n- ') + '\n\nفك الضغط من الأول أو ابعت الصورة دي.')
  }
}

async function boot() {
  setState('working', 'جاري تشغيل قاعدة البيانات…', 'wait')
  state.error = null
  state.pgPort = config.database.port
  state.backupDir = config.backup.copyDir || join(ROOT, 'var', 'backups')

  try {
    checkPackage()

    await initCluster({
      root: ROOT,
      dataDir: PATHS.data,
      password: config.database.superuserPassword,
      logFile: PATHS.postgresLog,
      log,
    })

    await startCluster({
      root: ROOT,
      dataDir: PATHS.data,
      port: config.database.port,
      logFile: PATHS.postgresLog,
      log,
      // Recorded the moment pg_ctl says the server started, before the readiness
      // wait: if that wait fails, this run still owns a running server and has to
      // stop it.
      onStarted: () => {
        startedPostgres = true
      },
    })

    setState('working', 'جاري تجهيز قاعدة البيانات…', 'wait')
    await ensureRolesAndDatabase({
      root: ROOT,
      port: config.database.port,
      superuser: config.database.superuser,
      superuserPassword: config.database.superuserPassword,
      database: config.database.database,
      ownerPassword: config.database.ownerPassword,
      appPassword: config.database.appPassword,
      logFile: log.file,
      log,
    })

    setState('working', 'جاري تحديث الجداول…', 'wait')
    await runAppScript('db/migrate.js')
    await runAppScript('db/grants.js')

    if (config.admin !== undefined && config.admin.pending === true) {
      setState('working', 'جاري إنشاء حساب الأدمن…', 'wait')
      await createAdmin()
    }

    setState('working', 'جاري تشغيل البرنامج…', 'wait')
    startApi()
    const up = await waitForUrl(`http://127.0.0.1:${config.app.apiPort}/health`, 120_000)
    if (!up) throw new Error('البرنامج مش بيرد على /health. شوف logs\\api.log.')

    await startWeb()

    state.appUrl = `http://127.0.0.1:${config.app.port}/`
    state.lanUrls = lanAddresses().map((entry) => `http://${entry.address}:${config.app.port}/`)
    writeClientShortcut()
    // Up: from here a crash is a crash, and the supervisor puts the API back.
    supervisionEnabled = true
    setState('running', 'شغال', 'ok')
    log.info(`ready: ${state.appUrl}  (network: ${state.lanUrls.join(', ') || 'none'})`)
  } catch (error) {
    // Nothing half-started is left behind: no PostgreSQL this run started, no
    // API, no port still held. The next attempt starts from a clean machine.
    await teardown('the start failed')
    throw error
  }
}

/**
 * Undoes what this run started, in the order that leaves no orphan.
 *
 * Only what this run started: a PostgreSQL that was already running before the
 * launcher came up belongs to whoever started it, and stopping it here would turn
 * a failed start into an outage.
 */
async function teardown(reason) {
  log.warn(`tearing down what this run started (${reason})`)
  // The API is going away because this run failed, not because it crashed: the
  // supervisor must not read its exit as something to fix.
  supervisionEnabled = false

  await stopTree(apiChild, { log })
  apiChild = null

  if (webServer !== null) {
    const server = webServer
    webServer = null
    await new Promise((resolve) => server.close(resolve))
  }

  if (startedPostgres) {
    try {
      await stopCluster({ root: ROOT, dataDir: PATHS.data, log, assumeRunning: true })
    } catch (error) {
      log.warn(`postgres did not stop during teardown: ${error.message}`)
    }
    startedPostgres = false
  }
}

/**
 * The admin account, once.
 *
 * `create-admin` always marks the account as needing a password change, which is
 * right for a generated temporary password and pointless for the one the person
 * chose in the setup page a minute ago. So the flag is cleared straight after,
 * through the owner role, and only on a first run.
 */
async function createAdmin() {
  await ensureAdmin({
    appDir: PATHS.app,
    connection: {
      root: ROOT,
      port: config.database.port,
      user: config.database.superuser,
      password: config.database.superuserPassword,
      database: config.database.database,
    },
    env: apiEnv(),
    admin: config.admin,
    logFile: log.file,
    log,
  })
  // The password is not kept anywhere after this: the account holds a hash.
  config.admin = { username: config.admin.username, fullName: config.admin.fullName }
  writeConfig(ROOT, config)
}

function startWeb() {
  if (webServer !== null) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const server = createWebServer({ webRoot: PATHS.web, apiPort: config.app.apiPort, log })
    server.once('error', (error) => {
      // A port that was free at first run can be taken later by something else.
      // Until the port is held, the program is not running, whatever the page
      // said a second ago.
      webServer = null
      reject(new Error(`الواجهة مش قادرة تفتح على المنفذ ${config.app.port}: ${error.message}`))
    })
    server.listen(config.app.port, '0.0.0.0', () => {
      webServer = server
      log.info(`web server on 0.0.0.0:${config.app.port}`)
      resolve()
    })
  })
}

/**
 * The file the other PCs use.
 *
 * A `.url` file is a plain text shortcut Windows opens with the default browser;
 * it needs no install, no admin and no drive mapping. It is rewritten on every
 * start with the address the host has now, because a DHCP lease is the usual
 * reason the address changes.
 */
function writeClientShortcut() {
  const url = state.lanUrls[0] ?? state.appUrl
  const body = `[InternetShortcut]\r\nURL=${url}\r\n`
  // Three places, all of them just a shortcut: the folder inside the package
  // that is meant to be shared, the local client folder, and the share named in
  // the config if there is one. None of them is the app, the config or the data.
  const folders = [PATHS.share, PATHS.client, config.shareDir].filter(
    (folder) => typeof folder === 'string' && folder !== '',
  )
  state.clientFile = join(folders[0], 'Islamiya1.url')
  for (const folder of folders) {
    try {
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'Islamiya1.url'), body, 'utf8')
    } catch (error) {
      log.warn(`could not write the client shortcut to ${folder}: ${error.message}`)
    }
  }
}

async function shutdown(reason) {
  if (stopping) return
  stopping = true
  supervisionEnabled = false
  setState('stopping', 'جاري الإيقاف…', 'wait')
  log.info(`stopping (${reason})`)

  await stopTree(apiChild, { log })
  apiChild = null
  if (webServer !== null) {
    const server = webServer
    webServer = null
    await new Promise((resolve) => server.close(resolve))
  }

  try {
    await stopCluster({ root: ROOT, dataDir: PATHS.data, log })
  } catch (error) {
    log.warn(`postgres stop failed: ${error.message}`)
  }

  rmSync(controlPortPath(ROOT), { force: true })
  if (controlServer !== null) controlServer.close()
  log.info('stopped')
  process.exit(0)
}

// ------------------------------------------------------------- first run setup

function newSecret(bytes = 48) {
  return randomBytes(bytes).toString('base64url')
}

async function applySetup(data) {
  // The app's own password rule, before anything is written: a password it would
  // refuse must not become the admin's password just because the launcher only
  // counted characters.
  await checkPassword({
    appDir: PATHS.app,
    username: String(data.username).trim().toLowerCase(),
    password: String(data.password),
  })

  const port = await findFreePort(Number(data.port), '0.0.0.0')
  const apiPort = await findFreePort(3100, '127.0.0.1')
  const pgPort = await findFreePort(5433, '127.0.0.1')

  config = {
    version: 1,
    createdAt: new Date().toISOString(),
    controlPort: state.controlPort,
    app: { port, apiPort },
    database: {
      port: pgPort,
      database: 'shaheen',
      superuser: 'postgres',
      superuserPassword: newSecret(24),
      ownerPassword: newSecret(24),
      appPassword: newSecret(24),
    },
    secrets: { jwt: newSecret(48), print: newSecret(48) },
    admin: {
      username: String(data.username).trim().toLowerCase(),
      fullName: String(data.fullName).trim(),
      password: String(data.password),
      pending: true,
    },
    backup: { copyDir: String(data.backupCopyDir ?? '').trim() },
    autostart: data.autostart === true,
  }

  writeConfig(ROOT, config)
  log.info('setup written to config\\shaheen.json')

  if (config.autostart) {
    const helper = join(ROOT, 'tools', 'Add-Autostart.vbs')
    if (existsSync(helper)) {
      const result = await run('wscript.exe', ['//nologo', helper], { timeoutMs: 30_000 })
      if (result.code !== 0) log.warn('could not add the Windows startup entry')
    }
  }
}

// ------------------------------------------------------------------------ main

async function main() {
  ensureFolders()
  log.info(`launcher starting (${process.platform}, node ${process.versions.node})`)

  config = readConfig(ROOT)

  // A second copy of the launcher (the user double-clicking while it already
  // runs) only opens the app: two Postgres servers on one data folder is the one
  // thing that must never happen.
  if (config !== null && (await alreadyRunning(config))) {
    log.info('already running; opening the app')
    openBrowser(`http://127.0.0.1:${config.app.port}/`)
    process.exit(0)
  }

  const controlPort =
    config?.controlPort ?? (await findFreePort(8791, '127.0.0.1'))
  state.controlPort = controlPort

  controlServer = createControlServer({
    getState: () => ({
      ...state,
      logTail: log.tail(30),
    }),
    onSetup: async (data) => {
      await applySetup(data)
      // The settings are written before the first start, and they are kept if
      // that start fails: the database passwords and the signing keys are in
      // there, and a cluster that has already been created keeps them. Throwing
      // the config away would leave a database nobody can open again.
      try {
        await boot()
      } catch (error) {
        fail(error.message)
      }
      return { next: '/status' }
    },
    onStop: (reason) => shutdown(reason),
    // A restart from a running program only needs the API back. From an error it
    // means "try the whole thing again": PostgreSQL, the migrations, the API.
    onRestart: async () => {
      if (state.mode === 'error') {
        try {
          await boot()
        } catch (error) {
          fail(error.message)
        }
        return
      }
      await restartApi()
    },
    log,
  })
  await new Promise((resolve, reject) => {
    controlServer.once('error', reject)
    controlServer.listen(controlPort, '127.0.0.1', resolve)
  })
  writeFileSync(controlPortPath(ROOT), String(controlPort), 'utf8')
  log.info(`control page on http://127.0.0.1:${controlPort}/status`)

  if (config === null) {
    setState('setup', 'محتاج إعداد أول مرة', 'wait')
    log.info('first run: opening the setup page')
    openBrowser(`http://127.0.0.1:${controlPort}/`)
    return // the setup handler takes it from here
  }

  try {
    await boot()
  } catch (error) {
    fail(error.message)
    return
  }

  if (!process.argv.includes('--quiet')) openBrowser(state.appUrl)
}

async function alreadyRunning(candidate) {
  if (candidate.controlPort === undefined) return false
  try {
    const response = await fetch(`http://127.0.0.1:${candidate.controlPort}/status`, {
      signal: AbortSignal.timeout(2000),
    })
    return response.ok
  } catch {
    return false
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    void shutdown(signal)
  })
}

main().catch((error) => {
  log.error(error.stack ?? error.message)
  fail(error.message)
})
