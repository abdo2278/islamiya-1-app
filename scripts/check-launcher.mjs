/**
 * A smoke test for the two servers the launcher puts up, on whatever machine is
 * building the release.
 *
 * It is deliberately not a test of PostgreSQL or of the app: those need Windows
 * and a real database. What it does check is the part that has no other way of
 * being seen without a workshop PC:
 *
 *   - the web server serves the built app, falls back to index.html for a route,
 *     answers a missing asset with 404, and never caches index.html;
 *   - /api and /health reach the API, with the client address passed through, so
 *     the login rate limit counts PCs and not the whole workshop;
 *   - the setup page loads, refuses a bad form, and accepts a good one;
 *   - the status page renders with every placeholder filled.
 *
 *   node scripts/check-launcher.mjs
 */
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createControlServer } from '../launcher/lib/control.mjs'
import { createWebServer } from '../launcher/lib/web.mjs'
import { findFreePort, isPortFree, lanAddresses } from '../launcher/lib/net.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const quiet = { info() {}, warn() {}, error() {}, tail: () => '', file: 'log' }

let failures = 0
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`  ok   ${name}`)
  } else {
    failures += 1
    console.log(`  FAIL ${name} ${detail}`)
  }
}

const work = mkdtempSync(join(tmpdir(), 'islamiya-check-'))
const webRoot = join(work, 'dist-web')
mkdirSync(join(webRoot, 'assets'), { recursive: true })
writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>app</title>')
writeFileSync(join(webRoot, 'sw.js'), 'self.addEventListener("install", () => {})')
writeFileSync(join(webRoot, 'assets', 'app-abc123.js'), 'console.log(1)')

// A stand-in for the API: answers /health and echoes what it was told about the
// client, which is the whole point of the proxy.
const api = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(
    JSON.stringify({
      path: req.url,
      forwardedFor: req.headers['x-forwarded-for'] ?? null,
      host: req.headers.host,
    }),
  )
})
const apiPort = await findFreePort(3921, '127.0.0.1')
await new Promise((done) => api.listen(apiPort, '127.0.0.1', done))

const webPort = await findFreePort(3922, '127.0.0.1')
const web = createWebServer({ webRoot, apiPort, log: quiet })
await new Promise((done) => web.listen(webPort, '127.0.0.1', done))
const base = `http://127.0.0.1:${webPort}`

console.log('web server')
{
  const index = await fetch(`${base}/`)
  check('index.html is served', index.status === 200 && (await index.text()).includes('<title>app</title>'))
  check('index.html is never cached', index.headers.get('cache-control') === 'no-store')

  const asset = await fetch(`${base}/assets/app-abc123.js`)
  check('a hashed asset is cached forever', asset.headers.get('cache-control').includes('immutable'))

  const route = await fetch(`${base}/permits/123`)
  check('an app route falls back to index.html', (await route.text()).includes('<title>app</title>'))

  const missing = await fetch(`${base}/assets/gone-999.js`)
  check('a missing asset is a 404, not the app', missing.status === 404)

  // The browser normalises a plain ../.. before sending it, so the interesting
  // case is the encoded one: the server must not walk out of dist-web with it.
  const traversal = await fetch(`${base}/%2e%2e/%2e%2e/%2e%2e/etc/passwd.json`)
  check('an encoded path outside the web folder is refused', traversal.status === 404)
  const escape = await fetch(`${base}/%2e%2e/%2e%2e/%2e%2e/etc/passwd`)
  check('no file outside the web folder is ever served', !(await escape.text()).includes('root:'))

  const health = await (await fetch(`${base}/health`)).json()
  check('/health reaches the API', health.path === '/health')

  const apiCall = await (await fetch(`${base}/api/v1/items`)).json()
  check('/api reaches the API', apiCall.path === '/api/v1/items')
  check('the client address is passed on', typeof apiCall.forwardedFor === 'string' && apiCall.forwardedFor.length > 0)
  check('the API sees itself as the host', apiCall.host === `127.0.0.1:${apiPort}`)
}

console.log('control server')
{
  let mode = 'setup'
  let setupData = null
  let failure = null
  const port = await findFreePort(3923, '127.0.0.1')
  const control = createControlServer({
    getState: () => ({
      ...(mode === 'setup'
        ? { mode: 'setup' }
        : {
            mode,
            stateClass: mode === 'error' ? 'bad' : 'ok',
            stateText: mode === 'error' ? 'واقف بسبب خطأ' : 'شغال',
            step: failure?.step ?? '',
            error: failure?.error ?? null,
            hint: failure?.hint ?? '',
            appUrl: mode === 'error' ? '' : 'http://127.0.0.1:8080/',
            controlPort: port,
            startedAt: new Date().toISOString(),
            lanUrls: ['http://192.168.1.5:8080/'],
            clientFile: 'C:\\Islamiya1\\client\\Islamiya1.url',
            pgPort: 5433,
            dataDir: 'C:\\Islamiya1\\data',
            backupDir: 'C:\\Islamiya1\\var\\backups',
            configFile: 'C:\\Islamiya1\\config\\shaheen.json',
            logTail: 'line one\nline two',
            logFile: 'C:\\Islamiya1\\logs\\launcher.log',
            apiLogFile: 'C:\\Islamiya1\\logs\\api.log',
          }),
    }),
    onSetup: async (data) => {
      setupData = data
      mode = 'running'
    },
    onStop: () => {},
    onRestart: async () => {},
    log: quiet,
  })
  await new Promise((done) => control.listen(port, '127.0.0.1', done))
  const controlBase = `http://127.0.0.1:${port}`

  const form = await fetch(`${controlBase}/`)
  check('the setup page loads', (await form.text()).includes('الإعداد الأول'))

  const bad = await fetch(`${controlBase}/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'ad', fullName: 'x', password: 'short', password2: 'short', port: 8080 }),
  })
  check('a bad setup form is refused', bad.status === 400)

  const shortPassword = await fetch(`${controlBase}/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', fullName: 'محمد أحمد', password: '123456789', password2: '123456789', port: 8080 }),
  })
  check('a nine-character password is refused', shortPassword.status === 400)

  const good = await fetch(`${controlBase}/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'admin',
      fullName: 'محمد أحمد',
      password: 'a-long-enough-password',
      password2: 'a-long-enough-password',
      port: 8080,
      backupCopyDir: '\\\\server\\backups',
      autostart: true,
    }),
  })
  check('a good setup form is accepted', good.status === 200 && setupData?.username === 'admin')

  const status = await (await fetch(`${controlBase}/status`)).text()
  check('the status page renders', status.includes('شغال'))
  check('no placeholder is left on the status page', !status.includes('{{'))
  check('the status page shows the network address', status.includes('192.168.1.5'))

  // What another copy of the launcher asks before it believes anything.
  const health = await (await fetch(`${controlBase}/healthz`)).json()
  check('/healthz says what this launcher is doing', health.mode === 'running' && health.pid === process.pid)
  check('/healthz says whether the app is up', health.appUrl === 'http://127.0.0.1:8080/')

  // The failure the Windows PC produced: the page has to name the step and the
  // one thing to do, and it must not offer a link to a program that is down.
  mode = 'error'
  failure = {
    step: 'تشغيل قاعدة البيانات',
    error: 'postgres did not accept a connection on 127.0.0.1:5433',
    hint: 'اتأكد إن مفيش نسخة تانية من البرنامج شغالة، وبعدين دوس «إعادة تشغيل».',
  }
  const failedPage = await (await fetch(`${controlBase}/status`)).text()
  check('a failed start names the step', failedPage.includes('تشغيل قاعدة البيانات'))
  check('a failed start says what to do', failedPage.includes('اعمل إيه'))
  check('a failed start has no link to a program that is down', !failedPage.includes('افتح البرنامج'))
  check('a failed start leaves no placeholder', !failedPage.includes('{{'))
  mode = 'running'
  failure = null

  const foreign = await fetch(`${controlBase}/stop`, {
    method: 'POST',
    headers: { origin: 'http://evil.example' },
  })
  check('another site cannot stop the program', foreign.status === 403)

  control.close()
}

console.log('ports and addresses')
check('a free port is reported free', await isPortFree(webPort + 50, '127.0.0.1'))
check('a taken port is reported taken', !(await isPortFree(webPort, '127.0.0.1')))
check('findFreePort skips a taken port', (await findFreePort(webPort, '127.0.0.1')) !== webPort)
check('a machine with no LAN still answers', Array.isArray(lanAddresses()))

web.close()
api.close()
rmSync(work, { recursive: true, force: true })

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
