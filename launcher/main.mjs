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
 * Two rules the second copy of this program made necessary (a machine where the
 * first start had failed, and every click after that opened a dead address):
 *
 *   - "already running" is a claim about two things, the status page and the app
 *     itself. A status page that answers while the app does not is a failed
 *     earlier run, not a running program: it is asked to stop and this run starts
 *     normally. Holding the control port is the lock, and it is taken before
 *     anything else is started;
 *   - only the launcher that is responsible for PostgreSQL stops it. A start that
 *     fails puts back what it started; a run that found a server another process
 *     started leaves it alone. `Stop-Islamiya1.vbs` still stops the database,
 *     because by then this process is the only launcher alive.
 *
 * `Stop-Islamiya1.vbs` asks this process to stop, which stops the API and then
 * PostgreSQL with `-m fast`: open transactions roll back and the data files are
 * flushed, so the next start needs no recovery pass.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  migrations: join(ROOT, 'app', 'dist', 'db', 'migrations'),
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
  // Which part of the start is running, or the one that failed. The status page
  // prints it, so "the program did not start" becomes "this step did not finish".
  step: '',
  error: null,
  hint: '',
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
  startedAt: new Date().toISOString(),
}

/**
 * The steps of a start, each with what to do when it is the one that failed.
 *
 * A person looking at the status page has no terminal and no log reader: the
 * label says where the start stopped, and the hint is one instruction, in the
 * words a storekeeper would use, that has a chance of working.
 */
const STEP = {
  package: {
    label: 'التحقق من ملفات النسخة',
    hint: 'فك ضغط النسخة من الأول في فولدر جديد، وشغّل Start-Islamiya1.vbs تاني. لو كررت نفس الرسالة، ابعت صورة الشاشة دي.',
  },
  cluster: {
    label: 'إنشاء قاعدة البيانات',
    hint: 'لو الجهاز ده جديد ومفيش أي بيانات عليه، امسح فولدر data وشغّل تاني. لو فيه بيانات متلمسش حاجة، وابعت صورة الشاشة دي مع ملف logs\\postgres.log.',
  },
  postgres: {
    label: 'تشغيل قاعدة البيانات',
    hint: 'اتأكد إن مفيش نسخة تانية من البرنامج شغالة على الجهاز، وبعدين دوس «إعادة تشغيل». لو كرر، ابعت صورة الشاشة دي مع ملف logs\\postgres.log.',
  },
  database: {
    label: 'تجهيز مستخدمي قاعدة البيانات',
    hint: 'دوس «إعادة تشغيل». لو كرر، ابعت صورة الشاشة دي مع ملف logs\\launcher.log.',
  },
  migrate: {
    label: 'تحديث جداول قاعدة البيانات',
    hint: 'دوس «إعادة تشغيل». لو كرر، ابعت صورة الشاشة دي مع ملف logs\\launcher.log: الرسالة فوق فيها اسم ملف التحديث اللي وقف.',
  },
  grants: {
    label: 'ضبط صلاحيات قاعدة البيانات',
    hint: 'دوس «إعادة تشغيل». لو كرر، ابعت صورة الشاشة دي مع ملف logs\\launcher.log.',
  },
  admin: {
    label: 'إنشاء حساب الأدمن',
    hint: 'دوس «إعادة تشغيل». لو كرر، ابعت صورة الشاشة دي مع ملف logs\\launcher.log.',
  },
  api: {
    label: 'تشغيل البرنامج',
    hint: 'افتح logs\\api.log وشوف آخر سطور. لو المنفذ مشغول ببرنامج تاني، اقفله من Task Manager ودوس «إعادة تشغيل».',
  },
  web: {
    label: 'فتح البرنامج على الشبكة',
    hint: 'المنفذ اللي البرنامج بيفتح عليه مشغول ببرنامج تاني: اقفله من Task Manager ودوس «إعادة تشغيل»، أو غيّر الرقم في config\\shaheen.json.',
  },
}

/** A failure that knows which step it belongs to and what to do about it. */
class StepError extends Error {
  constructor(step, message, hint) {
    super(message)
    this.step = step
    this.hint = hint
  }
}

/**
 * Runs one step of the start, and names it if it fails.
 *
 * Everything below throws plain errors with the program's own words in them
 * (psql's, tsc's, the app's); this is what attaches the step and the advice, so
 * the status page and the log say both.
 */
async function inStep(step, body) {
  state.step = step.label
  setState('working', `جاري ${step.label}…`)
  try {
    return await body()
  } catch (error) {
    throw error instanceof StepError ? error : new StepError(step.label, String(error.message ?? error), step.hint)
  }
}

let config = null
let controlServer = null
let webServer = null
let apiChild = null
let stopping = false
/** True when this run launched PostgreSQL: a failed start puts it back. */
let startedPostgres = false
/**
 * True when this run is the one answerable for PostgreSQL: it started it, or it
 * took over a server left behind by an earlier launcher that is no longer alive.
 * The Stop shortcut uses this; a failed start uses `startedPostgres`, so a server
 * somebody else started is never stopped by a run that merely found it.
 */
let postgresOwned = false
/** Off while a process is being stopped on purpose, so nothing respawns it. */
let supervisionEnabled = true
let restartingApi = false
let apiRestarts = []

function setState(mode, stateText, stateClass = mode === 'running' ? 'ok' : mode === 'error' ? 'bad' : 'wait') {
  state.mode = mode
  state.stateText = stateText
  state.stateClass = stateClass
}

/**
 * Reports a failed start where the person can see it.
 *
 * Nothing is closed here: while the app is down the status page is the only
 * thing on the machine that can explain itself, so it stays up and its address is
 * put in the browser. The launcher does not exit either — a launcher that exits
 * on an error leaves a browser tab pointing at a page nobody serves.
 */
function fail(error) {
  const step = error instanceof StepError ? error.step : STEP.package.label
  const hint =
    error instanceof StepError ? error.hint : 'ابعت صورة الشاشة دي مع ملف logs\\launcher.log، ودوس «إعادة تشغيل» بعد ما تتأكد إن مفيش نسخة تانية من البرنامج شغالة.'
  state.step = step
  state.hint = hint
  state.error = error instanceof StepError ? error.message : String(error.message ?? error)
  log.error(`stopped at: ${step}`)
  log.error(state.error)
  log.info(`what to do: ${hint}`)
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
    fail(new StepError(STEP.api.label, 'البرنامج وقف خمس مرات ورا بعض. افتح السجل وشوف آخر سطور api.log.', STEP.api.hint))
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
      fail(new StepError(STEP.api.label, error.message, STEP.api.hint))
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
  if (!up) fail(new StepError(STEP.api.label, 'البرنامج مش بيرد بعد إعادة التشغيل. شوف api.log.', STEP.api.hint))
  else supervisionEnabled = true
}

// -------------------------------------------------------------------- the run

function ensureFolders() {
  for (const dir of [PATHS.data, PATHS.logs, PATHS.run, PATHS.client, PATHS.share, join(ROOT, 'var', 'uploads'), join(ROOT, 'var', 'backups')]) {
    mkdirSync(dir, { recursive: true })
  }
}

function migrationFiles() {
  try {
    return readdirSync(PATHS.migrations).filter((name) => name.endsWith('.sql'))
  } catch {
    return []
  }
}

function checkPackage() {
  const problems = []
  if (!binariesPresent(ROOT)) problems.push('مجلد pgsql\\bin ناقص (ملفات PostgreSQL)')
  if (!existsSync(join(PATHS.app, 'dist', 'server.js'))) problems.push('مجلد app\\dist ناقص (بناء السيرفر)')
  if (!existsSync(join(PATHS.web, 'index.html'))) problems.push('مجلد app\\dist-web ناقص (بناء الواجهة)')
  // The migration runner reads .sql files beside itself, and tsc does not copy
  // them: a release packed without them starts, gets as far as the tables, and
  // dies on a scandir nobody can act on. Said here, where the step is named.
  if (migrationFiles().length === 0) {
    problems.push('مجلد app\\dist\\db\\migrations ناقص أو فاضي (ملفات تحديث قاعدة البيانات)')
  }
  if (problems.length > 0) {
    throw new Error('النسخة ناقصة ملفات:\n- ' + problems.join('\n- '))
  }
  // Printing falls back to the machine's Arabic face without these, which is
  // worth a line in the log but not a reason to refuse to start.
  if (!existsSync(join(PATHS.app, 'web', 'public', 'fonts', 'cairo.css'))) {
    log.warn('the Cairo faces are not in app\\web\\public\\fonts: permits and reports will print in the system Arabic face')
  }
}

async function boot() {
  state.error = null
  state.hint = ''
  state.pgPort = config.database.port
  state.backupDir = config.backup.copyDir || join(ROOT, 'var', 'backups')

  try {
    await inStep(STEP.package, () => checkPackage())

    await inStep(STEP.cluster, () =>
      initCluster({
        root: ROOT,
        dataDir: PATHS.data,
        password: config.database.superuserPassword,
        logFile: PATHS.postgresLog,
        log,
      }),
    )

    await inStep(STEP.postgres, async () => {
      const result = await startCluster({
        root: ROOT,
        dataDir: PATHS.data,
        port: config.database.port,
        logFile: PATHS.postgresLog,
        log,
        // Recorded the moment this run decides to start a server, before pg_ctl
        // is even asked: if anything below fails, the server it started has to be
        // stopped again, whether or not pg_ctl ever said it started.
        onStarted: () => {
          startedPostgres = true
          postgresOwned = true
        },
      })
      // A server already running in this folder, with no other launcher alive to
      // own it (this process holds the control port), is this installation's
      // database left behind by an earlier launcher. Taking it over is what keeps
      // Stop able to stop it; it is said out loud rather than assumed.
      if (result === 'already-running') {
        postgresOwned = true
        log.info('postgres was already running and no other launcher owns it; this run takes it over')
      }
    })

    await inStep(STEP.database, () =>
      ensureRolesAndDatabase({
        root: ROOT,
        port: config.database.port,
        superuser: config.database.superuser,
        superuserPassword: config.database.superuserPassword,
        database: config.database.database,
        ownerPassword: config.database.ownerPassword,
        appPassword: config.database.appPassword,
        logFile: log.file,
        log,
      }),
    )

    await inStep(STEP.migrate, () => runAppScript('db/migrate.js'))
    await inStep(STEP.grants, () => runAppScript('db/grants.js'))

    if (config.admin !== undefined && config.admin.pending === true) {
      await inStep(STEP.admin, () => createAdmin())
    }

    await inStep(STEP.api, async () => {
      startApi()
      const up = await waitForUrl(`http://127.0.0.1:${config.app.apiPort}/health`, 120_000)
      if (!up) throw new Error('البرنامج مش بيرد على /health بعد دقيقتين. شوف logs\\api.log.')
    })

    await inStep(STEP.web, () => startWeb())

    state.appUrl = `http://127.0.0.1:${config.app.port}/`
    state.lanUrls = lanAddresses().map((entry) => `http://${entry.address}:${config.app.port}/`)
    writeClientShortcut()
    // Up: from here a crash is a crash, and the supervisor puts the API back.
    supervisionEnabled = true
    state.step = ''
    setState('running', 'شغال', 'ok')
    log.info(`ready: ${state.appUrl}  (network: ${state.lanUrls.join(', ') || 'none'})`)
  } catch (error) {
    // Nothing half-started is left behind: no API, no port still held, and no
    // PostgreSQL this run started. The next attempt starts from a clean machine.
    await teardown('the start failed')
    throw error
  }
}

/**
 * Undoes what this run started, in the order that leaves no orphan.
 *
 * Only what this run started: a PostgreSQL that was already running before this
 * launcher came up belongs to whoever started it, and stopping it here would turn
 * a failed start into an outage. (`startedPostgres`, not `postgresOwned`: the
 * server this run took over is left for the Stop shortcut to end properly.)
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
    postgresOwned = false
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
  setState('stopping', 'جاري الإيقاف…')
  log.info(`stopping (${reason})`)

  await stopTree(apiChild, { log })
  apiChild = null
  if (webServer !== null) {
    const server = webServer
    webServer = null
    await new Promise((resolve) => server.close(resolve))
  }

  if (postgresOwned) {
    try {
      await stopCluster({ root: ROOT, dataDir: PATHS.data, log })
    } catch (error) {
      log.warn(`postgres stop failed: ${error.message}`)
    }
    postgresOwned = false
  } else {
    // Not this run's to stop: a database another process started is somebody
    // else's, and stopping it is how a "Stop" becomes an outage for them.
    log.info('postgres was started outside this launcher; leaving it running')
  }

  rmSync(controlPortPath(ROOT), { force: true })
  if (controlServer !== null) controlServer.close()
  log.info('stopped')
  process.exit(0)
}

// ------------------------------------------------------- one launcher per PC

/** The port the last run wrote for the Stop shortcut, or null. */
function readPortFile() {
  try {
    const port = Number(readFileSync(controlPortPath(ROOT), 'utf8').trim())
    return Number.isInteger(port) && port > 0 && port < 65_536 ? port : null
  } catch {
    return null
  }
}

/**
 * What the launcher on a port says about itself, or that nothing is there.
 *
 * `/healthz` is new in this version, so an older launcher answers it with 404.
 * That is still an answer: something is listening, and `mode: 'unknown'` says so
 * without guessing what it is.
 */
async function probeControl(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2500) })
    if (!response.ok) return { answers: true, mode: 'unknown', appUrl: '' }
    const body = await response.json().catch(() => ({}))
    return { answers: true, mode: String(body.mode ?? 'unknown'), appUrl: String(body.appUrl ?? '') }
  } catch {
    return { answers: false, mode: null, appUrl: '' }
  }
}

/** Whether the program itself answers on its own port. The other half of "running". */
async function appAnswers(port) {
  if (!Number.isInteger(port) || port <= 0) return false
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) })
    return response.ok
  } catch {
    return false
  }
}

/** Asks a launcher that is not serving the app to stop, and waits for it to go. */
async function askToStop(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/stop`, { method: 'POST', signal: AbortSignal.timeout(5000) })
  } catch {
    // It went away on its own while we were asking.
  }
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const state = await probeControl(port)
    if (!state.answers) return true
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return false
}

/**
 * Decides whether this launcher may start, and takes the control port.
 *
 * Three answers, and only one of them starts anything:
 *   - the status page answers and the app answers: it is running. Open it, leave;
 *   - the status page answers and says it is busy: another click is already
 *     starting this program. Open its page, leave — two servers on one data
 *     folder is the one thing that must never happen;
 *   - the status page answers and the app does not: an earlier start failed. It
 *     is asked to stop (that is what clears its half-started pieces and its port
 *     file), and this run starts from the normal path.
 */
async function claimControlPort() {
  const candidates = []
  for (const port of [config?.controlPort, readPortFile()]) {
    if (Number.isInteger(port) && port > 0 && port < 65_536 && !candidates.includes(port)) candidates.push(port)
  }

  for (const port of candidates) {
    const found = await probeControl(port)
    if (!found.answers) {
      // Nothing is listening: a port file left behind by a run that died is not a
      // lock, and leaving it would send the Stop shortcut to a dead port.
      if (readPortFile() === port) {
        log.info(`removing the port file of a launcher that is no longer running (${port})`)
        rmSync(controlPortPath(ROOT), { force: true })
      }
      continue
    }

    const appPort = config?.app?.port
    if ((found.mode === 'running' || found.mode === 'unknown') && (await appAnswers(appPort))) {
      log.info(`already running (status page on ${port}, app answering on ${appPort}); opening the app`)
      openBrowser(`http://127.0.0.1:${appPort}/`)
      return { started: false }
    }

    if (['starting', 'working', 'setup', 'stopping'].includes(found.mode)) {
      log.info(`another launcher is ${found.mode} on ${port}; opening its status page instead of starting a second one`)
      openBrowser(`http://127.0.0.1:${port}/status`)
      return { started: false }
    }

    log.warn(`a launcher on ${port} is not serving the app (${found.mode ?? 'unknown'}); asking it to stop, then starting here`)
    const gone = await askToStop(port)
    if (!gone) log.warn(`the launcher on ${port} did not stop; its port will be left alone`)
  }

  return { started: true }
}

function statusServer() {
  return createControlServer({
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
        fail(error)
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
          fail(error)
        }
        return
      }
      await restartApi()
    },
    log,
  })
}

async function listenControl(server, port) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
}

/**
 * Puts the status page up if it is not up.
 *
 * Called on the way out of a failure that happened before the control server
 * existed. Without it, the one thing that can explain a failed start would be
 * missing exactly when it is needed.
 */
async function ensureStatusPage() {
  if (controlServer !== null) return
  controlServer = statusServer()
  try {
    const port = await findFreePort(8791, '127.0.0.1')
    await listenControl(controlServer, port)
    state.controlPort = port
    writeFileSync(controlPortPath(ROOT), String(port), 'utf8')
    log.info(`control page on http://127.0.0.1:${port}/status`)
  } catch (error) {
    log.error(`could not put the status page up: ${error.message}`)
  }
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
  // runs) only opens the program — but only after the program has been asked, on
  // both ports, whether it is really there.
  const claim = await claimControlPort()
  if (!claim.started) {
    process.exit(0)
  }

  controlServer = statusServer()
  let controlPort = 0
  for (let attempt = 0; attempt < 3 && controlPort === 0; attempt += 1) {
    const candidate = await findFreePort(attempt === 0 ? (config?.controlPort ?? readPortFile() ?? 8791) : 8791 + attempt, '127.0.0.1')
    try {
      await listenControl(controlServer, candidate)
      controlPort = candidate
    } catch (error) {
      if (attempt === 2) throw error
      log.warn(`control port ${candidate} is taken (${error.message}); trying the next one`)
    }
  }
  state.controlPort = controlPort
  writeFileSync(controlPortPath(ROOT), String(controlPort), 'utf8')
  log.info(`control page on http://127.0.0.1:${controlPort}/status`)
  // Kept in the config too, so the next run looks here first instead of searching
  // from 8791 again.
  if (config !== null && config.controlPort !== controlPort) {
    config.controlPort = controlPort
    writeConfig(ROOT, config)
  }

  if (config === null) {
    setState('setup', 'محتاج إعداد أول مرة')
    log.info('first run: opening the setup page')
    openBrowser(`http://127.0.0.1:${controlPort}/`)
    return // the setup handler takes it from here
  }

  try {
    await boot()
  } catch (error) {
    fail(error)
    return
  }

  if (!process.argv.includes('--quiet')) openBrowser(state.appUrl)
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    void shutdown(signal)
  })
}

main().catch(async (error) => {
  log.error(error.stack ?? error.message)
  // The status page comes first: it is the only thing on this machine that can
  // say what went wrong, and a failure here is exactly when it must exist.
  await ensureStatusPage()
  fail(error)
})
