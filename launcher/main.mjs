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
  sql,
  startCluster,
  stopCluster,
} from './lib/postgres.mjs'
import { run, tailOf } from './lib/proc.mjs'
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
  log.info(`starting the API on 127.0.0.1:${config.app.apiPort}`)
  const child = spawn(process.execPath, [join(PATHS.app, 'dist', 'server.js')], {
    cwd: ROOT,
    env: apiEnv(),
    windowsHide: true,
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
    if (stopping || restartingApi) return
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
    if (stopping) return
    try {
      startApi()
    } catch (error) {
      fail(error.message)
    }
  }, 3000)
}

async function restartApi() {
  restartingApi = true
  if (apiChild !== null) {
    apiChild.kill()
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  restartingApi = false
  startApi()
  const up = await waitForUrl(`http://127.0.0.1:${config.app.apiPort}/health`, 60_000)
  if (!up) fail('البرنامج مش بيرد بعد إعادة التشغيل. شوف api.log.')
}

// -------------------------------------------------------------------- the run

function ensureFolders() {
  for (const dir of [PATHS.data, PATHS.logs, PATHS.run, PATHS.client, join(ROOT, 'var', 'uploads'), join(ROOT, 'var', 'backups')]) {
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

  startWeb()

  state.appUrl = `http://127.0.0.1:${config.app.port}/`
  state.lanUrls = lanAddresses().map((entry) => `http://${entry.address}:${config.app.port}/`)
  writeClientShortcut()
  setState('running', 'شغال', 'ok')
  log.info(`ready: ${state.appUrl}  (network: ${state.lanUrls.join(', ') || 'none'})`)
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
  const { username, fullName, password } = config.admin
  try {
    await runAppScript('db/create-admin.js', ['--username', username, '--name', fullName, '--password', password])
  } catch (error) {
    // A first run that died after the account was made would otherwise be stuck
    // for ever: the account exists, so creating it again refuses. Keep it and
    // carry on; the password is the one written in the config file.
    if (!String(error.message).includes('already exists')) throw error
    log.warn(`the admin account ${username} already existed; kept it as it is`)
  }
  await sql({
    root: ROOT,
    port: config.database.port,
    user: config.database.superuser,
    password: config.database.superuserPassword,
    database: config.database.database,
    statements: `UPDATE users SET must_change_password = false WHERE username = '${username}';`,
    logFile: log.file,
  })
  config.admin = { username, fullName }
  writeConfig(ROOT, config)
  log.info(`admin account ${username} created`)
}

function startWeb() {
  if (webServer !== null) return
  webServer = createWebServer({ webRoot: PATHS.web, apiPort: config.app.apiPort, log })
  webServer.on('error', (error) => fail(`الواجهة مش قادرة تفتح على المنفذ ${config.app.port}: ${error.message}`))
  webServer.listen(config.app.port, '0.0.0.0', () => {
    log.info(`web server on 0.0.0.0:${config.app.port}`)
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
  const file = join(PATHS.client, 'Islamiya1.url')
  writeFileSync(file, `[InternetShortcut]\r\nURL=${url}\r\n`, 'utf8')
  state.clientFile = file
}

async function shutdown(reason) {
  if (stopping) return
  stopping = true
  setState('stopping', 'جاري الإيقاف…', 'wait')
  log.info(`stopping (${reason})`)

  if (apiChild !== null) {
    apiChild.kill()
    apiChild = null
  }
  if (webServer !== null) webServer.close()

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
      try {
        await boot()
      } catch (error) {
        // The setup page keeps the message: it is the screen the person is
        // looking at, and it is the only place they will read it.
        config = null
        rmSync(PATHS.config, { force: true })
        setState('setup', 'محتاج إعداد أول مرة', 'wait')
        throw new Error(error.message)
      }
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
