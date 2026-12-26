/**
 * The admin account: created once, and repairable if a start died half way.
 *
 * `db/create-admin.js` refuses when the account already exists, which is right
 * for a script and wrong for a launcher: a first run that stopped after creating
 * the account would otherwise leave an install nobody can sign in to. So:
 *
 *   - no account yet  -> the app's own script creates it;
 *   - account exists  -> its password is set to the one typed on the setup page,
 *                        hashed with the app's own hasher, so the password the
 *                        person chose is always the password that works;
 *   - either way      -> `must_change_password` is cleared, because the password
 *                        is theirs and not a temporary one.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sql } from './postgres.mjs'
import { run, tailOf } from './proc.mjs'

/**
 * Hashes the password with the app's own hasher, in a child process.
 *
 * A child rather than an import: the hasher pulls in argon2's native module and
 * the app's module graph, and this process should not hold either. The password
 * travels in the environment, never on a command line where a process list can
 * read it.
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
  const { username, fullName, password } = admin
  const connect = { ...connection, statements: '', logFile }
  const exists = async () =>
    (await sql({ ...connect, statements: `SELECT 1 FROM users WHERE username = '${username}';` })) === '1'

  if (!(await exists())) {
    try {
      const result = await run(
        process.execPath,
        [join(appDir, 'dist', 'db', 'create-admin.js'), '--username', username, '--name', fullName, '--password', password],
        { env, logFile, timeoutMs: 120_000 },
      )
      if (result.code !== 0) throw new Error(`create-admin failed:\n${tailOf(result.output)}`)
      log.info(`admin account ${username} created`)
    } catch (error) {
      if (!String(error.message).includes('already exists')) throw error
      log.warn(`admin ${username} was created by an earlier attempt; setting the password from the setup page`)
      await resetPassword({ connect, appDir, env, username, password, log })
    }
  } else {
    await resetPassword({ connect, appDir, env, username, password, log })
  }

  await sql({
    ...connect,
    statements: `UPDATE users SET must_change_password = false WHERE username = '${username}';`,
  })
  return 'ok'
}

async function resetPassword({ connect, appDir, env, username, password, log }) {
  const hash = await hashPassword({ appDir, env, password })
  await sql({
    ...connect,
    // The hash is base64 and `$`-separated: it contains no quote, and a quote
    // would be the only way this statement could be broken.
    statements: `UPDATE users SET password_hash = '${hash}' WHERE username = '${username}';`,
  })
  log.info(`password for ${username} set from the setup page`)
}
