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
import { appendFileSync } from 'node:fs'

/**
 * @param {string} exe
 * @param {string[]} args
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, logFile?: string, timeoutMs?: number}} options
 * @returns {Promise<{code: number|null, output: string}>}
 */
export function run(exe, args, options = {}) {
  const { cwd, env, logFile, timeoutMs = 300_000 } = options
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd,
      env: env ?? process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let output = ''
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

    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`${exe} did not finish within ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)

    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, output })
    })
  })
}

/** The last few lines of a program's output, for an error message. */
export function tailOf(output, lines = 12) {
  return output.trim().split('\n').slice(-lines).join('\n')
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
  try {
    child.kill()
  } catch {
    // Already gone.
  }
  if (await waitExit(child, graceMs)) return true

  log?.warn?.(`process ${pid} did not stop within ${Math.round(graceMs / 1000)}s; forcing`)
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      process.kill(pid, 'SIGKILL')
    }
  } catch {
    // Nothing left to kill.
  }
  return waitExit(child, 5000)
}
