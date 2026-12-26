/**
 * The admin account: created once, and repairable if a start died half way.
 *
 * Two rules this file keeps:
 *
 *   - the password is judged by the app's own rule, not by a second opinion here.
 *     `checkPasswordRules` from the app's build rejects a short password, the
 *     username itself, and the 200 most common passwords; a launcher that only
 *     counted characters would let a weaker password in through the front door;
 *   - the plaintext password never reaches a command line. It goes to the child
 *     that hashes it in the environment, and the hash is handed to psql the same
 *     way, so it is not in a process list either. What psql does receive on its
 *     command line is nothing typed by a person: the values are read inside psql
 *     from the environment with `\getenv`.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sql } from './postgres.mjs'
import { run, tailOf } from './proc.mjs'

/** The shape the setup page accepts: lower-case, no spaces, no quotes, no SQL. */
const USERNAME = /^[a-z0-9._-]{3,32}$/

/** The app's own reasons, in the words the person reading the form will get. */
const REASONS = {
  'at least 10 characters': 'لازم ١٠ حروف على الأقل',
  'not the same as the username': 'مش تكون نفس اسم المستخدم',
  'not one of the 200 most common passwords': 'مش كلمة مرور شائعة',
}

/**
 * Runs the app's password code in a child process.
 *
 * A child rather than an import: it pulls in argon2's native module and the
 * app's module graph, and the launcher should hold neither. `mode` is 'check'
 * (does this password pass the app's rule?) or 'hash' (check, then hash it).
 */
async function runPasswordChild({ appDir, username, password, mode }) {
  const module = pathToFileURL(join(appDir, 'dist', 'lib', 'passwords.js')).href
  const script = `
    const { checkPasswordRules, hashPassword } = await import(${JSON.stringify(module)})
    try {
      checkPasswordRules(process.env.SHAHEEN_ADMIN_PASSWORD, process.env.SHAHEEN_ADMIN_USERNAME)
    } catch (error) {
      process.stderr.write(JSON.stringify(error?.details?.reasons ?? [error?.message ?? 'rejected']))
      process.exit(2)
    }
    if (${JSON.stringify(mode)} === 'hash') {
      process.stdout.write(await hashPassword(process.env.SHAHEEN_ADMIN_PASSWORD))
    }
  `
  return run(process.execPath, ['--input-type=module', '--eval', script], {
    env: {
      ...process.env,
      SHAHEEN_ADMIN_PASSWORD: password,
      SHAHEEN_ADMIN_USERNAME: username,
    },
    timeoutMs: 60_000,
  })
}

function describe(result) {
  let reasons = []
  try {
    reasons = JSON.parse(result.output.trim().split('\n').filter(Boolean).pop() ?? '[]')
  } catch {
    reasons = []
  }
  if (reasons.length === 0) reasons = ['كلمة المرور دي مش مسموحة']
  return reasons.map((reason) => REASONS[reason] ?? reason).join('، ')
}

/** Throws with the app's own reasons when the password would be refused there. */
export async function checkPassword({ appDir, username, password }) {
  const result = await runPasswordChild({ appDir, username, password, mode: 'check' })
  if (result.code === 2) throw new Error(`كلمة المرور مرفوضة: ${describe(result)}`)
  if (result.code !== 0) throw new Error(`مش قادر أتحقق من كلمة المرور:\n${tailOf(result.output)}`)
}

async function hashPassword({ appDir, username, password }) {
  const result = await runPasswordChild({ appDir, username, password, mode: 'hash' })
  if (result.code === 2) throw new Error(`كلمة المرور مرفوضة: ${describe(result)}`)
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

  // The app's rule runs here too: the setup page's own check is a convenience,
  // this is the one that decides.
  const hash = await hashPassword({ appDir, username, password })

  const base = { ...connection, logFile }

  const existing =
    (await sql({ ...base, vars: { username }, statements: `SELECT 1 FROM users WHERE username = :'username';` })) === '1'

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
