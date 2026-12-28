/**
 * The little window that stays open behind the program: 127.0.0.1:<control port>.
 *
 * Two jobs, both for a person who is not going to read a log file:
 *
 *   - before the first run finishes, it is the setup form;
 *   - afterwards it is the status page: is it running, what is the address for
 *     the other PCs, what does the last line of the log say, and the two buttons
 *     the shortcuts also press (restart, stop).
 *
 * It listens on the loopback address only, so nothing on the network can reach
 * it. A request that a browser sends from another site is refused: the page has
 * no business stopping the workshop's program.
 */
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PAGES = join(dirname(fileURLToPath(import.meta.url)), '..', 'pages')

function page(name) {
  return readFileSync(join(PAGES, name), 'utf8')
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function sendHtml(res, html) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(html)
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > limit) reject(new Error('request too large'))
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

/** True for a request this page itself made (no Origin, or our own). */
function sameOrigin(req) {
  const origin = req.headers.origin
  if (origin === undefined) return true
  const host = req.headers.host
  return host !== undefined && (origin === `http://${host}` || origin === `http://127.0.0.1:${host.split(':')[1]}`)
}

export function createControlServer({ getState, onSetup, onStop, onRestart, log }) {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const state = getState()

    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/status')) {
        if (state.mode === 'setup') return sendHtml(res, page('setup.html'))
        return sendHtml(res, renderStatus(state))
      }

      // What another copy of the launcher asks before it believes anything: the
      // state, and whether this process is still the one holding the port. A
      // browser tab is not evidence, and neither is a port file on its own.
      if (req.method === 'GET' && url.pathname === '/healthz') {
        return sendJson(res, 200, {
          mode: state.mode ?? 'unknown',
          step: state.step ?? '',
          appUrl: state.appUrl ?? '',
          controlPort: state.controlPort ?? 0,
          pid: process.pid,
          startedAt: state.startedAt ?? null,
        })
      }

      if (req.method === 'POST' && url.pathname === '/setup' && state.mode === 'setup') {
        if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden' })
        const data = JSON.parse(await readBody(req))
        const problem = validateSetup(data)
        if (problem !== null) return sendJson(res, 400, { error: problem })
        const result = await onSetup(data)
        return sendJson(res, 200, { next: result?.next ?? '/status' })
      }

      if (req.method === 'POST' && (url.pathname === '/stop' || url.pathname === '/restart')) {
        if (!sameOrigin(req)) return sendJson(res, 403, { error: 'forbidden' })
        // Stop works in every state, including the setup page and a start that
        // went wrong: the shortcut must never be a button that does nothing.
        if (state.mode === 'stopping') return sendJson(res, 409, { error: 'البرنامج بيقف بالفعل.' })
        if (url.pathname === '/stop') {
          sendJson(res, 200, { ok: true })
          setTimeout(() => onStop('status page'), 200)
          return
        }
        await onRestart()
        return sendJson(res, 200, { ok: true })
      }

      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Not found')
    } catch (error) {
      log.error(`control server: ${error.message}`)
      sendJson(res, 500, { error: error.message })
    }
  })
}

function validateSetup(data) {
  const username = String(data.username ?? '').trim().toLowerCase()
  const fullName = String(data.fullName ?? '').trim()
  const password = String(data.password ?? '')
  const port = Number(data.port)

  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return 'اسم المستخدم لازم ٣ حروف على الأقل، حروف إنجليزي وأرقام بس.'
  if (fullName.length < 3) return 'اكتب الاسم بالكامل.'
  if (password !== String(data.password2 ?? '')) return 'كلمتين المرور مش زي بعض.'
  if (password.length < 10) return 'كلمة المرور لازم ١٠ حروف على الأقل.'
  if (password.toLowerCase() === username) return 'كلمة المرور مش ممكن تكون نفس اسم المستخدم.'
  if (!Number.isInteger(port) || port < 1024 || port > 65000) return 'المنفذ لازم رقم بين 1024 و 65000.'
  return null
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function renderStatus(state) {
  const template = page('status.html')
  const step = typeof state.step === 'string' ? state.step : ''
  // The failed start says three things in one block: where it stopped, what the
  // program said, and the one thing to do about it. A person with no terminal
  // needs all three to act, and the hint is written for them, not for a developer.
  const errorBlock =
    state.error === null || state.error === undefined
      ? ''
      : `<div class="error">${
          step === '' ? '' : `<div class="step">الخطوة اللي وقفت عندها: ${escapeHtml(step)}</div>`
        }<div class="message">${escapeHtml(state.error)}</div>${
          typeof state.hint === 'string' && state.hint !== ''
            ? `<div class="advice">اعمل إيه: ${escapeHtml(state.hint)}</div>`
            : ''
        }</div>`

  // Nothing to open while the program is down: a button that goes nowhere is
  // worse than no button.
  const appButton =
    typeof state.appUrl === 'string' && state.appUrl !== ''
      ? `<a class="btn primary" href="${escapeHtml(state.appUrl)}" target="_blank">افتح البرنامج</a>`
      : ''

  return template
    .replaceAll('{{STATE_CLASS}}', state.stateClass)
    .replaceAll('{{STATE_TEXT}}', escapeHtml(state.stateText))
    .replaceAll('{{ERROR_BLOCK}}', errorBlock)
    .replaceAll('{{APP_BUTTON}}', appButton)
    .replaceAll('{{STEP_TEXT}}', escapeHtml(step === '' ? '—' : step))
    .replaceAll('{{APP_URL}}', escapeHtml(state.appUrl))
    .replaceAll('{{LAN_URLS}}', escapeHtml(state.lanUrls.join('   ') || 'مفيش شبكة'))
    .replaceAll('{{CLIENT_FILE}}', escapeHtml(state.clientFile))
    .replaceAll('{{PG_PORT}}', escapeHtml(String(state.pgPort)))
    .replaceAll('{{DATA_DIR}}', escapeHtml(state.dataDir))
    .replaceAll('{{BACKUP_DIR}}', escapeHtml(state.backupDir))
    .replaceAll('{{CONFIG_FILE}}', escapeHtml(state.configFile))
    .replaceAll('{{LOG_TAIL}}', escapeHtml(state.logTail))
    .replaceAll('{{LOG_FILE}}', escapeHtml(state.logFile))
    .replaceAll('{{API_LOG_FILE}}', escapeHtml(state.apiLogFile))
}
