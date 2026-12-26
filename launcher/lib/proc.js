/**
 * Running a program and waiting for it.
 *
 * Every child is started with no window (windowsHide) and its output is written
 * to a log file, because there is no console to print it on. A non-zero exit
 * carries the last lines of that output, so the failure that reaches the status
 * page says what the program said.
 */
import { spawn } from 'node:child_process'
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
