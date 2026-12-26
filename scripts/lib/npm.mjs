/**
 * Running npm on Windows without a shell.
 *
 * Since Node 18.20 and 20.12, `execFileSync('npm.cmd', ...)` fails with EINVAL:
 * Node refuses to spawn a `.cmd` without a shell, because doing so safely was the
 * hole CVE-2024-27980 closed. A build script that only ever ran on Linux would
 * not notice until somebody built a release on the workshop PC.
 *
 * So npm is run the way npm itself runs it: the CLI's JavaScript file, through
 * the same node binary that is running this script. That needs no shell, quotes
 * nothing, and behaves the same on every platform.
 *
 * If the CLI cannot be found — a stripped Node install, a packaged runtime — the
 * fallback is the `.cmd` with `shell: true`, which is the one form Windows
 * accepts. The arguments passed here are flags, never user text.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

function npmCli() {
  const fromEnv = process.env.npm_execpath
  if (fromEnv !== undefined && fromEnv !== '' && /npm-cli\.js$/.test(fromEnv) && existsSync(fromEnv)) return fromEnv

  const beside = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (existsSync(beside)) return beside

  // The global prefix, for a Node installed from a tarball rather than an msi.
  const prefix = join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return existsSync(prefix) ? prefix : null
}

export function runNpm(args, { cwd, stdio = 'inherit' } = {}) {
  const cli = npmCli()
  if (cli !== null) {
    return execFileSync(process.execPath, [cli, ...args], { cwd, stdio })
  }
  return execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
    cwd,
    stdio,
    shell: process.platform === 'win32',
  })
}
