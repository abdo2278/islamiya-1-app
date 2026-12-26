/**
 * The web server the other PCs talk to.
 *
 * In development two things run: the API on 3000 and Vite on 5173, and the plan
 * puts Caddy in front of both on the workshop machine. Caddy is one more program
 * to install, so this file is the same job in the language already present:
 *
 *   - `/api/...` and `/health` are passed to the API, which listens on the
 *     loopback address only and is therefore unreachable from the other PCs;
 *   - everything else is a file from the built app (`app\dist-web`), with the
 *     single-page fallback the app expects.
 *
 * The API trusts X-Forwarded-* from the loopback address (`trustProxy:
 * 'loopback'` in the app), so the real client address is passed through and the
 * login rate limit counts each PC separately instead of the whole workshop as
 * one.
 */
import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { request as httpRequest } from 'node:http'
import { basename, extname, join, normalize, sep } from 'node:path'

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
}

/** Files that must never be served from a cache, or an update never arrives. */
const NO_STORE_NAMES = new Set(['index.html', 'sw.js', 'manifest.webmanifest'])

function isApiPath(url) {
  return url === '/health' || url.startsWith('/health?') || url.startsWith('/api/')
}

export function createWebServer({ webRoot, apiPort, log }) {
  const server = createServer((req, res) => {
    if (isApiPath(req.url ?? '/')) return proxy(req, res, apiPort, log)
    return serveFile(req, res, webRoot, log)
  })
  return server
}

function proxy(req, res, apiPort, log) {
  const remote = req.socket.remoteAddress ?? ''
  const headers = { ...req.headers }
  delete headers.connection
  delete headers['keep-alive']
  // Nothing a client says about itself is passed on. The API trusts this proxy
  // because it is on the loopback address, so a header a client sent would let
  // anyone on the LAN choose the address the login rate limit counts.
  delete headers['x-forwarded-for']
  delete headers['x-forwarded-proto']
  delete headers['x-forwarded-host']
  delete headers.forwarded
  headers.host = `127.0.0.1:${apiPort}`
  headers['x-forwarded-for'] = remote
  headers['x-forwarded-proto'] = 'http'
  if (req.headers.host !== undefined) headers['x-forwarded-host'] = req.headers.host

  const upstream = httpRequest(
    { host: '127.0.0.1', port: apiPort, method: req.method, path: req.url, headers },
    (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(res)
    },
  )
  upstream.on('error', (error) => {
    log.warn(`proxy to the API failed: ${error.message}`)
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    }
    res.end('The API is not answering. See logs\\api.log.')
  })
  req.pipe(upstream)
}

function serveFile(req, res, webRoot, log) {
  let path
  try {
    path = decodeURIComponent((req.url ?? '/').split('?')[0])
  } catch {
    // A malformed %-escape is the caller's mistake, not a reason to crash.
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Bad request')
    return
  }
  // normalize + the prefix check below keep ".." from walking out of dist-web.
  const relative = normalize(path).replace(/^([/\\])+/, '')
  let file = join(webRoot, relative)

  const inside = file === webRoot || file.startsWith(webRoot + sep)
  const missing = !inside || !existsSync(file) || statSync(file).isDirectory()

  if (missing) {
    // A missing asset is a real 404 (a stale service worker asking for an old
    // chunk); a missing page is the app's own route, so it gets index.html.
    if (extname(path) !== '' && extname(path) !== '.html') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Not found')
      return
    }
    file = join(webRoot, 'index.html')
    if (!existsSync(file)) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('The web build is missing (app\\dist-web\\index.html). Run npm run build:web in the app repo, then npm run make:release here.')
      return
    }
  }

  const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'
  const headers = { 'content-type': type, 'x-content-type-options': 'nosniff' }
  // Vite puts a content hash in every asset name, so those never change under
  // the same URL. index.html, the service worker and the manifest do change,
  // and a cached copy of them is how a workshop keeps running last month's app.
  const name = basename(file)
  if (NO_STORE_NAMES.has(name)) headers['cache-control'] = 'no-store'
  else if (path.startsWith('/assets/')) headers['cache-control'] = 'public, max-age=31536000, immutable'
  else headers['cache-control'] = 'no-cache'
  res.writeHead(200, headers)
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const stream = createReadStream(file)
  stream.on('error', (error) => {
    log.warn(`could not read ${file}: ${error.message}`)
    res.end()
  })
  stream.pipe(res)
}
