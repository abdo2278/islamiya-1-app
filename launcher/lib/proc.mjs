/**
 * Running a program and waiting for it.
 *
 * Every child is started with no window (windowsHide) and its output is written
 * to a log file, because there is no console to print it on. A non-zero exit
 * carries the last lines of that output, so the failure that reaches the status
 * page says what the program said.
 *
 * Stopping is the other half: a child that is asked to go away must be waited
 * for, and forced if it does not. A stop that returns before the process is gone
 * leaves the next start fighting the previous one for a port or a data folder.
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, readFileSync, readdirSync } from 'node:fs'

/**
 * @param {string} exe
 * @param {string[]} args
 * @param {{
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   logFile?: string,
 *   timeoutMs?: number,
 *   waitFor?: 'close'|'exit',
 *   onTimeout?: 'reject'|'resolve',
 * }} options
 * @returns {Promise<{code: number|null, output: string, timedOut?: boolean}>}
 *
 * `waitFor: 'exit'` is for a program that starts something else and lets it
 * inherit its output handles. `pg_ctl start` is exactly that on Windows: it
 * hands its console handles to `postgres.exe`, so the pipes stay open after
 * pg_ctl itself is gone and a wait for `close` never ends — which is how a
 * launcher came to call a server that was already up a 120-second failure. The
 * process's own exit is the thing to wait for there; whether the server it
 * started is up is a question for the server, not for pg_ctl's pipes.
 *
 * `onTimeout: 'resolve'` returns `{code: null, timedOut: true}` and leaves the
 * program alone. Killing a program that may be in the middle of starting a
 * database is worse than going on to ask the database whether it is there.
 */
export function run(exe, args, options = {}) {
  const { cwd, env, logFile, timeoutMs = 300_000, waitFor = 'close', onTimeout = 'reject' } = options
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd,
      env: env ?? process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let output = ''
    let settled = false
    const collect = (chunk) => {
      const text = chunk.toString()
      output += text
      if (logFile !== undefined) {
        try {
          appendFileSync(logFile, text, 'utf8')
        } catch {
          // The run matters more than its log.
        }
      }
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)

    const settle = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }

    const timer = setTimeout(() => {
      if (onTimeout === 'resolve') {
        settle(resolve, { code: null, output, timedOut: true })
        return
      }
      child.kill()
      settle(reject, new Error(`${exe} did not finish within ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)

    child.on('error', (error) => settle(reject, error))
    // `exit` fires when the process itself is gone; `close` only once every
    // stream it shared is closed too.
    child.on('exit', (code) => {
      if (waitFor === 'exit') settle(resolve, { code, output })
    })
    child.on('close', (code) => settle(resolve, { code, output }))
  })
}

/** The last few lines of a program's output, for an error message. */
export function tailOf(output, lines = 12) {
  return output.trim().split('\n').slice(-lines).join('\n')
}

/** Every process below this one, depth first, from /proc. */
function descendants(pid) {
  const children = new Map()
  try {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, 'utf8')
        const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
        if (!children.has(parent)) children.set(parent, [])
        children.get(parent).push(Number(entry))
      } catch {
        // The process ended while we were reading.
      }
    }
  } catch {
    return []
  }
  const found = []
  const walk = (parent) => {
    for (const child of children.get(parent) ?? []) {
      found.push(child)
      walk(child)
    }
  }
  walk(pid)
  return found
}

function isRunning(pid) {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3)
    return state !== 'Z' && state !== 'X'
  } catch {
    return true
  }
}

/** Resolves true when the child has exited, false when the wait ran out. */
export function waitExit(child, timeoutMs) {
  if (child === null || child === undefined) return Promise.resolve(true)
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    child.once('exit', () => finish(true))
  })
}

/**
 * Stops a child and everything it started, and does not return until it is gone.
 *
 * On Windows a killed Node leaves whatever it spawned behind, and `taskkill /T`
 * is the only thing that walks the tree. The graceful attempt comes first so the
 * app's own shutdown handler (close the server, drain the pool) gets its chance.
 */
export async function stopTree(child, { graceMs = 8000, log } = {}) {
  if (child === null || child === undefined) return true
  const pid = child.pid

  if (process.platform === 'win32') {
    // There is no graceful signal on Windows: child.kill() is TerminateProcess,
    // and it leaves the children (the print browser, pg_dump) running. /T walks
    // the tree and /F stops asking. Done first, because once the parent is gone
    // there is no tree left to walk.
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    } catch {
      // Already gone, or not ours.
    }
    return waitExit(child, 5000)
  }

  // POSIX. Two things, because one alone is not enough: the child leads its own
  // group (it is started with detached), so -pid reaches everything it started;
  // and its descendants are listed and signalled by pid, because a group signal
  // does not always reach a grandchild that was re-parented on the way.
  //
  // The list is taken once, before anything is signalled: as soon as the parent
  // dies its children belong to init, and a later scan would find nothing to
  // kill while they are still running.
  const family = descendants(pid)

  const signalGroup = (signal) => {
    try {
      process.kill(-pid, signal)
    } catch {
      try {
        child.kill(signal)
      } catch {
        // Already gone.
      }
    }
  }
  const signalFamily = (signal) => {
    for (const descendant of family) {
      try {
        process.kill(descendant, signal)
      } catch {
        // Already gone.
      }
    }
  }

  signalGroup('SIGTERM')
  signalFamily('SIGTERM')

  const parentGone = await waitExit(child, graceMs)
  if (parentGone && family.every((descendant) => !isRunning(descendant))) return true

  log?.warn?.(`process ${pid} or its children did not stop within ${Math.round(graceMs / 1000)}s; forcing`)
  signalGroup('SIGKILL')
  signalFamily('SIGKILL')
  return waitExit(child, 5000)
}
