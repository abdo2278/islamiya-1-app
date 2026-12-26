/**
 * The admin account: created once, and repairable if a start died half way.
 *
 * The app's own `create-admin` takes the password on its command line, and a
 * command line is readable by other processes on the machine. A launcher that
 * keeps the password in a variable and hands it to psql through the environment
 * is the smaller surface, so this module does the two statements itself:
 *
 *   - no account yet -> INSERT, with the password hashed by the app's own hasher;
 *   - account exists -> UPDATE its hash, so a first run that stopped half way
 *     leaves an install that can always be signed in to;
 *   - either way      -> `must_change_password` is false, because the password is
 *     the one the person chose on the setup page, not a temporary one.
 *
 * Every value is bound by psql (`:'name'`), never interpolated, and the username
 * is checked against the same shape the setup page enforces before it is used.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sql } from './postgres.mjs'
import { run, tailOf } from './proc.mjs'

/** The shape the setup page accepts: lower-case, no spaces, no quotes, no SQL. */
const USERNAME = /^[a-z0-9._-]{3,32}$/

/**
 * Hashes the password with the app's own hasher, in a child process.
 *
 * A child rather than an import: the hasher pulls in argon2's native module and
 * the app's module graph, and this process should not hold either. The password
 * travels in the environment, never on a command line.
 */
async function hashPassword({ appDir, env, password }) {
  const module = pathToFileURL(join(appDir, 'dist', 'lib', 'passwords.js')).href
  const script =
    `const { hashPassword } = await import(${JSON.stringify(module)});` +
    `process.stdout.write(await hashPassword(process.env.SHAHEEN_ADMIN_PASSWORD))`
  const result = await run(process.execPath, ['--input-type=module', '--eval', script], {
    env: { ...env, SHAHEEN_ADMIN_PASSWORD: password },
    timeoutMs: 60_000,
  })
  if (result.code !== 0 || result.output.trim() === '') {
    throw new Error(`could not hash the admin password:\n${tailOf(result.output)}`)
  }
  return result.output.trim()
}

export async function ensureAdmin({ appDir, connection, env, admin, logFile, log }) {
  const username = String(admin?.username ?? '').trim().toLowerCase()
  const fullName = String(admin?.fullName ?? '').trim()
  const password = String(admin?.password ?? '')

  if (!USERNAME.test(username)) {
    throw new Error(`"${admin?.username ?? ''}" is not a usable user name: lower-case letters, digits, dot, dash or underscore, 3 to 32 characters.`)
  }
  if (fullName === '') throw new Error('the admin account needs a name.')
  if (password.length < 10) throw new Error('the admin password is shorter than ten characters.')

  const base = { ...connection, logFile }

  const existing =
    (await sql({ ...base, vars: { username }, statements: `SELECT 1 FROM users WHERE username = :'username';` })) === '1'

  const hash = await hashPassword({ appDir, env, password })

  if (existing) {
    await sql({
      ...base,
      vars: { username, hash },
      statements: `UPDATE users SET password_hash = :'hash', must_change_password = false WHERE username = :'username';`,
    })
    log.info(`admin ${username} already existed; its password is the one from the setup page`)
  } else {
    await sql({
      ...base,
      vars: { username, fullName, hash },
      statements:
        `INSERT INTO users (username, full_name, role, password_hash, must_change_password) ` +
        `VALUES (:'username', :'fullName', 'admin', :'hash', false);`,
    })
    log.info(`admin ${username} created`)
  }
}
