/**
 * The launcher's own log.
 *
 * The launcher runs with no window, so a file is the only place a person can
 * look afterwards. Every line is timestamped and mirrored to stdout: when the
 * launcher is started from a console by hand, the same text is on screen.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function makeLogger(logsDir) {
  mkdirSync(logsDir, { recursive: true })
  const file = join(logsDir, 'launcher.log')

  function write(level, message) {
    const line = `${new Date().toISOString()} ${level.padEnd(5)} ${message}`
    try {
      appendFileSync(file, line + '\n', 'utf8')
    } catch {
      // A log that cannot be written must not stop the program.
    }
    try {
      process.stdout.write(line + '\n')
    } catch {
      // No console attached: normal when started hidden.
    }
  }

  return {
    file,
    info: (message) => write('INFO', message),
    warn: (message) => write('WARN', message),
    error: (message) => write('ERROR', message),
    /** The last lines of the file, for the status page. */
    tail: (lines = 40) => {
      try {
        return readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n')
      } catch {
        return ''
      }
    },
  }
}
