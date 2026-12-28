/**
 * The start-up failure paths, run for real.
 *
 * Everything here is a stand-in except the launcher itself: fake `initdb`,
 * `pg_ctl`, `pg_isready` and `psql` shell scripts, and a fake API, arranged so a
 * chosen step fails. The launcher is then started as a process, exactly as the
 * Start shortcut starts it, and the test reads what it actually did: which
 * programs it called, in what order, and what is left running afterwards.
 *
 * Three things this proves, which no amount of reading the code can:
 *
 *   a. PostgreSQL is stopped again when it started and the readiness wait failed
 *      — the ordering that would otherwise leave a server holding the data folder;
 *   b. a killed API is not put back by the supervisor while the launcher is
 *      tearing the start down;
 *   c. stopping a process takes its children with it, not just the parent.
 *
 * And four that come from the first Windows PC (December 28):
 *
 *   f. a pg_ctl that exits while its output is still held open — the Windows
 *      pipe behaviour — does not make the launcher call a live server a failure;
 *   g. a status page left answering by a failed run is not taken for "already
 *      running": it is asked to stop and the normal start happens;
 *   h. a launcher that found PostgreSQL already running does not stop it;
 *   i. a failed start says which step failed and what to do, and keeps its page.
 *
 *   node scripts/check-boot.mjs            (all of them)
 *   node scripts/check-boot.mjs --case c
 */
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findFreePort } from '../launcher/lib/net.mjs'
import { stopTree, waitExit } from '../launcher/lib/proc.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const caseArg = process.argv.includes('--case') ? process.argv[process.argv.indexOf('--case') + 1] : 'all'
const quiet = { info() {}, warn() {}, error() {}, tail: () => '', file: 'log' }

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else {
    failures += 1
    console.log(`  FAIL ${name} ${detail}`)
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** A folder that looks enough like a release for the launcher to start. */
function makeRoot(env) {
  const root = mkdtempSync(join(tmpdir(), 'islamiya-boot-'))
  const calls = join(root, 'calls.txt')
  writeFileSync(calls, '')

  cpSync(join(ROOT, 'launcher'), join(root, 'launcher'), { recursive: true })

  const bin = join(root, 'pgsql', 'bin')
  mkdirSync(bin, { recursive: true })
  const script = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/sh\nCALLS="${calls}"\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  script('initdb', 'echo initdb >> "$CALLS"\nfor last; do :; done\nexit 0')
  script(
    'pg_ctl',
    [
      'case "$1" in',
      `  status) echo status >> "$CALLS"; exit ${env.pgStatusExit ?? 3} ;;`,
      // `start` normally exits at once. `pgStartHoldsPipes` reproduces what
      // pg_ctl does on Windows: the server it starts inherits its output, so the
      // parent is gone but the pipe stays open. A launcher that waits for the
      // pipe hangs for its whole timeout; one that waits for the process does not.
      env.pgStartHoldsPipes
        ? '  start) echo pg-start >> "$CALLS"; ( sleep 30 ) & exit 0 ;;'
        : '  start) echo pg-start >> "$CALLS"; exit 0 ;;',
      '  stop) echo pg-stop >> "$CALLS"; exit 0 ;;',
      'esac',
      'exit 0',
    ].join('\n'),
  )
  script('pg_isready', `echo pg-isready >> "$CALLS"\nexit ${env.pgReadyExit ?? 0}`)
  script('psql', 'echo psql >> "$CALLS"\nexit 0')

  mkdirSync(join(root, 'app', 'dist', 'db'), { recursive: true })
  // What `npm run sync` carries over from the app repo: the migration runner
  // reads these beside itself, and the launcher refuses a package without them.
  mkdirSync(join(root, 'app', 'dist', 'db', 'migrations'), { recursive: true })
  writeFileSync(join(root, 'app', 'dist', 'db', 'migrations', '001_test.sql'), 'select 1;\n')
  mkdirSync(join(root, 'app', 'web', 'public', 'fonts'), { recursive: true })
  writeFileSync(join(root, 'app', 'web', 'public', 'fonts', 'cairo.css'), '/* stand-in */\n')
  mkdirSync(join(root, 'app', 'dist-web'), { recursive: true })
  writeFileSync(join(root, 'app', 'dist-web', 'index.html'), '<html></html>')
  writeFileSync(join(root, 'app', 'package.json'), '{"name":"fake","version":"0.0.0","type":"module"}')
  mkdirSync(join(root, 'app', 'dist', 'lib'), { recursive: true })
  writeFileSync(
    join(root, 'app', 'dist', 'lib', 'passwords.js'),
    `export function checkPasswordRules(plain, username) {
      const reasons = []
      if (plain.length < 10) reasons.push('at least 10 characters')
      if (plain.toLowerCase() === String(username).toLowerCase()) reasons.push('not the same as the username')
      if (plain.toLowerCase() === 'password123') reasons.push('not one of the 200 most common passwords')
      if (reasons.length > 0) {
        const error = new Error('That password is not allowed')
        error.details = { reasons }
        throw error
      }
    }
    export async function hashPassword(plain) {
      return 'argon2id$fake$' + Buffer.from(plain).toString('base64')
    }`,
  )
  writeFileSync(
    join(root, 'app', 'dist', 'server.js'),
    `import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
appendFileSync(process.env.CALLS_FILE, 'api-start ' + process.pid + '\\n')
${env.apiCrash ? 'process.exit(1)' : `
createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"ok"}') }
  else { res.writeHead(404); res.end() }
}).listen(Number(process.env.PORT), '127.0.0.1')`}
`,
  )
  for (const script of ['migrate.js', 'grants.js']) {
    writeFileSync(join(root, 'app', 'dist', 'db', script), 'process.exit(0)\n')
  }

  mkdirSync(join(root, 'config'), { recursive: true })
  if (env.portFile === true) {
    // What a run that died leaves behind: the Stop shortcut's pointer to a port
    // nobody is listening on any more.
    mkdirSync(join(root, 'run'), { recursive: true })
    writeFileSync(join(root, 'run', 'control.port'), String(env.controlPort))
  }
  writeFileSync(
    join(root, 'config', 'shaheen.json'),
    JSON.stringify(
      {
        version: 1,
        createdAt: new Date().toISOString(),
        controlPort: env.controlPort,
        app: { port: env.appPort, apiPort: env.apiPort },
        database: {
          port: 5599,
          database: 'shaheen',
          superuser: 'postgres',
          superuserPassword: 'fake-superuser-password',
          ownerPassword: 'fake-owner-password',
          appPassword: 'fake-app-password',
        },
        secrets: { jwt: 'x'.repeat(64), print: 'y'.repeat(64) },
        backup: { copyDir: '' },
        autostart: false,
      },
      null,
      2,
    ),
  )
  return { root, calls }
}

async function waitForStatus(port, needle, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(1500) })
      const text = await response.text()
      if (text.includes(needle)) return true
    } catch {
      // Not up yet.
    }
    await sleep(300)
  }
  return false
}

function freePort(start) {
  for (let port = start; port < start + 40; port += 1) {
    try {
      execFileSync('sh', ['-c', `command -v lsof >/dev/null && lsof -i :${port} >/dev/null 2>&1`])
    } catch {
      return port
    }
  }
  return start
}

// ---------------------------------------------------------------- case a and b

/** Three free ports, so a leaked process from an earlier run cannot poison a case. */
async function ports() {
  return {
    controlPort: await findFreePort(8891, '127.0.0.1'),
    appPort: await findFreePort(8901, '127.0.0.1'),
    apiPort: await findFreePort(8911, '127.0.0.1'),
  }
}

async function runBootCase({ label, env, expect, timeoutMs }) {
  console.log(`\n${label}`)
  const { root, calls } = makeRoot(env)
  const child = spawn(process.execPath, [join(root, 'launcher', 'main.mjs'), '--quiet'], {
    env: { ...process.env, CALLS_FILE: calls },
    stdio: 'ignore',
  })

  try {
    const failed = await waitForStatus(env.controlPort, 'واقف بسبب خطأ', timeoutMs)
    check('the launcher reports the failed start on its status page', failed)

    const log = existsSync(join(root, 'logs', 'launcher.log')) ? readFileSync(join(root, 'logs', 'launcher.log'), 'utf8') : ''
    const called = readFileSync(calls, 'utf8').split('\n').filter(Boolean)
    expect({ log, called })
  } finally {
    child.kill()
    await waitExit(child, 8000)
    rmSync(root, { recursive: true, force: true })
  }
}

if (caseArg === 'all' || caseArg === 'a') {
  // A case that is meant to fail should not spend two minutes failing.
  process.env.ISLAMIYA_PG_READY_MS = '4000'
  await runBootCase({
    label: 'a. PostgreSQL started, readiness never passes',
    env: { pgReadyExit: 1, ...(await ports()) },
    timeoutMs: 60_000,
    expect: ({ log, called }) => {
      check('pg_ctl start was called', called.includes('pg-start'))
      check('the readiness check ran', called.includes('pg-isready'))
      check('teardown stopped the PostgreSQL this run started', called.includes('pg-stop'), `calls: ${called.join(', ')}`)
      check('the log says which step failed', log.includes('stopped at: تشغيل قاعدة البيانات'))
      check('the log says the server never accepted a connection', log.includes('did not accept a connection'))
    },
  })
}

if (caseArg === 'all' || caseArg === 'b') {
  console.log('\nb. the API dies straight after it is started')
  const env = { apiCrash: true, ...(await ports()) }
  const { root, calls } = makeRoot(env)
  const child = spawn(process.execPath, [join(root, 'launcher', 'main.mjs'), '--quiet'], {
    env: { ...process.env, CALLS_FILE: calls },
    stdio: 'ignore',
  })
  try {
    // The supervisor waits three seconds before putting a dead API back, so ten
    // seconds of watching is enough to see whether it did.
    await sleep(10_000)
    const afterCrash = readFileSync(calls, 'utf8').split('\n').filter((line) => line.startsWith('api-start')).length
    check('the API is not put back while the start is still being resolved', afterCrash === 1, `starts: ${afterCrash}`)

    await fetch(`http://127.0.0.1:${env.controlPort}/stop`, { method: 'POST' }).catch(() => {})
    await sleep(4000)
    const afterStop = readFileSync(calls, 'utf8').split('\n').filter((line) => line.startsWith('api-start')).length
    const log = existsSync(join(root, 'logs', 'launcher.log')) ? readFileSync(join(root, 'logs', 'launcher.log'), 'utf8') : ''
    check('a stop does not resurrect the API either', afterStop === 1, `starts: ${afterStop}`)
    check('the launcher stopped cleanly', log.includes('stopped'))
  } finally {
    child.kill()
    await waitExit(child, 8000)
    rmSync(root, { recursive: true, force: true })
  }
}

// -------------------------------------------------------------------- case c

if (caseArg === 'all' || caseArg === 'c') {
  console.log('\nc. stopping a process takes its children with it')
  const marker = mkdtempSync(join(tmpdir(), 'islamiya-tree-'))
  const childFile = join(marker, 'grandchild.pid')
  const parent = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
      import { spawn } from 'node:child_process'
      import { writeFileSync } from 'node:fs'
      const grandchild = spawn(process.execPath, ['--input-type=module', '--eval', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
      writeFileSync(process.env.CHILD_FILE, String(grandchild.pid))
      setInterval(() => {}, 1000)
      `,
    ],
    { detached: true, stdio: 'ignore', env: { ...process.env, CHILD_FILE: childFile } },
  )

  let grandchildPid = 0
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (existsSync(childFile)) {
      grandchildPid = Number(readFileSync(childFile, 'utf8'))
      if (grandchildPid > 0) break
    }
    await sleep(150)
  }
  check('the grandchild is running before the stop', grandchildPid > 0 && isAlive(grandchildPid))

  await stopTree(parent, { graceMs: 3000, log: quiet })
  await sleep(800)
  check('the parent is gone', !isAlive(parent.pid))
  check('the grandchild is gone too', !isAlive(grandchildPid), `pid ${grandchildPid} still alive`)
  rmSync(marker, { recursive: true, force: true })
}

/**
 * Whether a pid is a running process.
 *
 * A zombie is not running: in a container without a reaping init, a killed
 * orphan keeps its pid until somebody collects it, and `kill(pid, 0)` still
 * succeeds. The state column of /proc/<pid>/stat is the honest answer.
 */
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const after = stat.slice(stat.lastIndexOf(')') + 2)
    const state = after.slice(0, 1)
    return state !== 'Z' && state !== 'X'
  } catch {
    return true
  }
}

if (caseArg === 'all' || caseArg === 'd') {
  console.log('\nd. a restart pressed while the supervisor is waiting to respawn')
  const env = await ports()
  const { root, calls } = makeRoot(env)
  const child = spawn(process.execPath, [join(root, 'launcher', 'main.mjs'), '--quiet'], {
    env: { ...process.env, CALLS_FILE: calls },
    stdio: 'ignore',
  })
  try {
    const up = await waitForStatus(env.controlPort, 'شغال', 30_000)
    check('the program came up', up)

    const starts = () => readFileSync(calls, 'utf8').split('\n').filter((line) => line.startsWith('api-start')).length
    const firstPid = Number((readFileSync(calls, 'utf8').match(/api-start (\d+)/) ?? [])[1] ?? 0)
    check('the API was started once', starts() === 1)

    // Killed the way a crash would, then restart pressed inside the supervisor's
    // three-second window: without the re-check this is where a second API is
    // started and the first is left orphaned.
    try {
      process.kill(firstPid, 'SIGKILL')
    } catch {
      // Already gone.
    }
    await sleep(400)
    await fetch(`http://127.0.0.1:${env.controlPort}/restart`, { method: 'POST' }).catch(() => {})
    await sleep(8000)

    const total = starts()
    if (total !== 2) {
      console.log('--- calls ---')
      console.log(readFileSync(calls, 'utf8'))
      console.log('--- launcher log ---')
      console.log(readFileSync(join(root, 'logs', 'launcher.log'), 'utf8').split('\n').slice(-12).join('\n'))
    }
    check('exactly one API was started for the restart', total === 2, `starts: ${total}`)
    const healthy = await fetch(`http://127.0.0.1:${env.apiPort}/health`).then((r) => r.ok).catch(() => false)
    check('the API answers after the restart', healthy)
  } finally {
    await fetch(`http://127.0.0.1:${env.controlPort}/stop`, { method: 'POST' }).catch(() => {})
    await sleep(1500)
    child.kill()
    await waitExit(child, 8000)
    rmSync(root, { recursive: true, force: true })
  }
}

if (caseArg === 'all' || caseArg === 'e') {
  console.log("\ne. the setup page uses the app's own password rule, then the program comes up")
  const env = await ports()
  const { root, calls } = makeRoot(env)
  // No config yet, so this is a real first run: the launcher picks its own control
  // port and writes it to run\control.port. Read it from there.
  rmSync(join(root, 'config', 'shaheen.json'), { force: true })
  const child = spawn(process.execPath, [join(root, 'launcher', 'main.mjs'), '--quiet'], {
    env: { ...process.env, CALLS_FILE: calls },
    stdio: 'ignore',
  })
  const portFile = join(root, 'run', 'control.port')
  for (let attempt = 0; attempt < 60 && !existsSync(portFile); attempt += 1) await sleep(200)
  env.controlPort = Number(readFileSync(portFile, 'utf8').trim())
  console.log(`  (first-run control port ${env.controlPort})`)
  const form = (password) => ({
    username: 'admin',
    fullName: 'محمد أحمد',
    password,
    password2: password,
    port: env.appPort,
    backupCopyDir: '',
    autostart: false,
  })
  try {
    await waitForStatus(env.controlPort, 'الإعداد الأول', 15_000)

    const weak = await fetch(`http://127.0.0.1:${env.controlPort}/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(form('password123')),
    })
    const weakBody = await weak.json()
    check('a password the app refuses is refused here', weak.ok === false, JSON.stringify(weakBody))
    check('the refusal says why, in Arabic', String(weakBody.error ?? '').includes('مرفوضة'), String(weakBody.error ?? ''))
    check('nothing was written before the password passed', !existsSync(join(root, 'config', 'shaheen.json')))

    const good = await fetch(`http://127.0.0.1:${env.controlPort}/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(form('a-good-long-password')),
    })
    check('a password that passes is accepted', good.ok === true)

    const running = await waitForStatus(env.controlPort, 'شغال', 30_000)
    check('the program reaches "running"', running)
    const config = JSON.parse(readFileSync(join(root, 'config', 'shaheen.json'), 'utf8'))
    check('the admin password is not kept in the config', config.admin.password === undefined)
    check('the API was started', readFileSync(calls, 'utf8').includes('api-start'))
  } finally {
    await fetch(`http://127.0.0.1:${env.controlPort}/stop`, { method: 'POST' }).catch(() => {})
    await sleep(1500)
    child.kill()
    await waitExit(child, 8000)
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------- the first Windows PC

if (caseArg === 'all' || caseArg === 'f') {
  console.log('\nf. pg_ctl start leaves its output open (what it does on Windows)')
  const env = await ports()
  const { root, calls } = makeRoot({ ...env, pgStartHoldsPipes: true, pgReadyExit: 0 })
  const child = spawn(process.execPath, [join(root, 'launcher', 'main.mjs'), '--quiet'], {
    env: { ...process.env, CALLS_FILE: calls },
    stdio: 'ignore',
  })
  try {
    const up = await waitForStatus(env.controlPort, 'شغال', 40_000)
    check('the launcher comes up while pg_ctl output is still held open', up)
    const log = readFileSync(join(root, 'logs', 'launcher.log'), 'utf8')
    check('readiness was asked of the server', log.includes('postgres is accepting connections'))
    check('pg_ctl was never called a timeout', !log.includes('did not finish within'))
    const app = await fetch(`http://127.0.0.1:${env.appPort}/`).then((r) => r.ok).catch(() => false)
    check('the app is serving', app)
  } finally {
    await fetch(`http://127.0.0.1:${env.controlPort}/stop`, { method: 'POST' }).catch(() => {})
    await sleep(1500)
    child.kill()
    await waitExit(child, 8000)
    rmSync(root, { recursive: true, force: true })
  }
}

if (caseArg === 'all' || caseArg === 'g') {
  console.log('\ng. a status page left behind by a failed run is not "already running"')
  const env = await ports()
  const { root, calls } = makeRoot({ ...env, portFile: true, pgReadyExit: 0 })

  // The earlier run: a launcher that is still alive in its error state, holding
  // the control port and its port file, and serving no app at all. That is what
  // made every later click open a dead address.
  const stale = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
      import { createServer } from 'node:http'
      import { appendFileSync } from 'node:fs'
      const server = createServer((req, res) => {
        if (req.url === '/healthz') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ mode: 'error', step: 'تشغيل قاعدة البيانات', appUrl: '', controlPort: Number(process.env.STALE_PORT), pid: process.pid }))
          return
        }
        if (req.url === '/stop') {
          appendFileSync(process.env.CALLS_FILE, 'stale-stop\\n')
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{"ok":true}')
          setTimeout(() => process.exit(0), 300)
          return
        }
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<html>status</html>')
      })
      server.listen(Number(process.env.STALE_PORT), '127.0.0.1')
      `,
    ],
    { env: { ...process.env, STALE_PORT: String(env.controlPort), CALLS_FILE: calls }, stdio: 'ignore' },
  )

  let staleUp = false
  for (let attempt = 0; attempt < 40 && !staleUp; attempt += 1) {
    staleUp = await fetch(`http://127.0.0.1:${env.controlPort}/healthz`)
      .then((response) => response.ok)
      .catch(() => false)
    if (!staleUp) await sleep(150)
  }
  check('the failed run is answering on the control port', staleUp)

  const child = spawn(process.execPath, [join(root, 'launcher', 'main.mjs'), '--quiet'], {
    env: { ...process.env, CALLS_FILE: calls },
    stdio: 'ignore',
  })
  try {
    const up = await waitForStatus(env.controlPort, 'شغال', 40_000)
    check('the launcher starts normally instead of believing it is running', up)
    const log = readFileSync(join(root, 'logs', 'launcher.log'), 'utf8')
    check('it did not report "already running"', !log.includes('already running'))
    check('it asked the failed launcher to stop', readFileSync(calls, 'utf8').includes('stale-stop'))
    check('it started PostgreSQL itself', readFileSync(calls, 'utf8').includes('pg-start'))
    const app = await fetch(`http://127.0.0.1:${env.appPort}/`).then((r) => r.ok).catch(() => false)
    check('the app is serving', app)
  } finally {
    await fetch(`http://127.0.0.1:${env.controlPort}/stop`, { method: 'POST' }).catch(() => {})
    await sleep(1500)
    child.kill()
    await waitExit(child, 8000)
    stale.kill()
    await waitExit(stale, 4000)
    rmSync(root, { recursive: true, force: true })
  }
}

if (caseArg === 'all' || caseArg === 'h') {
  console.log('\nh. PostgreSQL found already running is taken over, and Stop ends it')
  const env = await ports()
  const { root, calls } = makeRoot({ ...env, pgStatusExit: 0, pgReadyExit: 0 })
  const child = spawn(process.execPath, [join(root, 'launcher', 'main.mjs'), '--quiet'], {
    env: { ...process.env, CALLS_FILE: calls },
    stdio: 'ignore',
  })
  try {
    const up = await waitForStatus(env.controlPort, 'شغال', 30_000)
    check('the program comes up', up)
    const log = readFileSync(join(root, 'logs', 'launcher.log'), 'utf8')
    check('the log says postgres was already running', log.includes('postgres already running'))
    check('the log says this run takes it over', log.includes('takes it over'))
    check('it did not start a second server', !readFileSync(calls, 'utf8').includes('pg-start'))

    await fetch(`http://127.0.0.1:${env.controlPort}/stop`, { method: 'POST' }).catch(() => {})
    await sleep(3000)
    const called = readFileSync(calls, 'utf8')
    check('Stop ends the database this installation owns', called.includes('pg-stop'), `calls: ${called.split('\n').filter(Boolean).join(', ')}`)
    const afterStop = readFileSync(join(root, 'logs', 'launcher.log'), 'utf8')
    check('the launcher stopped cleanly', afterStop.includes('stopped'))
  } finally {
    child.kill()
    await waitExit(child, 8000)
    rmSync(root, { recursive: true, force: true })
  }
}

if (caseArg === 'all' || caseArg === 'i') {
  console.log('\ni. a failed start names the step, says what to do, and keeps its page')
  process.env.ISLAMIYA_PG_READY_MS = '4000'
  const env = await ports()
  const { root, calls } = makeRoot({ ...env, pgReadyExit: 1 })
  const child = spawn(process.execPath, [join(root, 'launcher', 'main.mjs'), '--quiet'], {
    env: { ...process.env, CALLS_FILE: calls },
    stdio: 'ignore',
  })
  try {
    const failed = await waitForStatus(env.controlPort, 'واقف بسبب خطأ', 40_000)
    check('the status page reports the failure', failed)
    const page = await (await fetch(`http://127.0.0.1:${env.controlPort}/status`)).text()
    check('the page names the step that failed', page.includes('تشغيل قاعدة البيانات'))
    check('the page says what to do, in Arabic', page.includes('اعمل إيه') && page.includes('إعادة تشغيل'))
    check('the page offers no dead link to the app', !page.includes('افتح البرنامج'))
    check('no placeholder is left on the page', !page.includes('{{'))

    // The page is the only thing on the machine that can explain itself: it has
    // to still be there once the failure has settled.
    await sleep(3000)
    const still = await fetch(`http://127.0.0.1:${env.controlPort}/status`).then((r) => r.ok).catch(() => false)
    check('the status page is still being served after the failure', still)

    const log = readFileSync(join(root, 'logs', 'launcher.log'), 'utf8')
    check('the log names the step', log.includes('stopped at: تشغيل قاعدة البيانات'))
    check('the log says what to do', log.includes('what to do:'))
  } finally {
    child.kill()
    await waitExit(child, 8000)
    rmSync(root, { recursive: true, force: true })
  }
}

console.log(failures === 0 ? '\nall boot checks passed' : `\n${failures} boot check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
