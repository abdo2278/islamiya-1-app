/**
 * The PostgreSQL that travels with the program.
 *
 * Nothing is installed on the machine: these are the portable binaries from
 * postgresql.org's Windows build, unpacked into `pgsql\` beside the launcher,
 * and a cluster created once inside `data\`. The launcher starts it, stops it,
 * and asks it questions over the loopback address only, so no other machine can
 * reach the database directly.
 *
 * Every call passes the port on the command line instead of relying on a
 * postgresql.conf that somebody might edit: one place decides the port, and that
 * place is the config file the first run wrote.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run, tailOf } from './proc.mjs'

const EXT = process.platform === 'win32' ? '.exe' : ''

export function pgBinaries(root) {
  const bin = join(root, 'pgsql', 'bin')
  return {
    bin,
    initdb: join(bin, `initdb${EXT}`),
    pgCtl: join(bin, `pg_ctl${EXT}`),
    pgIsReady: join(bin, `pg_isready${EXT}`),
    psql: join(bin, `psql${EXT}`),
    pgDump: join(bin, `pg_dump${EXT}`),
  }
}

export function binariesPresent(root) {
  const { initdb, pgCtl, psql } = pgBinaries(root)
  return existsSync(initdb) && existsSync(pgCtl) && existsSync(psql)
}

/** The flags every start carries: the chosen port, loopback only. */
function startOptions(port) {
  return `-p ${port} -c listen_addresses=127.0.0.1`
}

/**
 * Creates the cluster, once.
 *
 * `--auth-host=scram-sha-256` means a client needs the superuser password even
 * from the same machine; the password is generated at first run and kept in the
 * config file. `--locale=C` keeps dates and numbers out of the hands of the
 * Windows locale, which is what the SQL in the app expects.
 */
export async function initCluster({ root, dataDir, password, logFile, log }) {
  if (existsSync(join(dataDir, 'PG_VERSION'))) return false

  const { initdb } = pgBinaries(root)
  const secretFile = join(mkdtempSync(join(tmpdir(), 'islamiya-initdb-')), 'pw.txt')
  writeFileSync(secretFile, password, { encoding: 'utf8', mode: 0o600 })
  try {
    log.info('creating the database cluster (first run)')
    const result = await run(
      initdb,
      [
        '-D', dataDir,
        '-U', 'postgres',
        `--pwfile=${secretFile}`,
        '--encoding=UTF8',
        '--locale=C',
        // Both host and local lines: on Windows there is no local socket, and
        // initdb takes the flag anyway, so one rule covers both platforms.
        '--auth=scram-sha-256',
      ],
      { logFile, timeoutMs: 300_000 },
    )
    if (result.code !== 0) {
      throw new Error(`initdb failed:\n${tailOf(result.output)}`)
    }
    return true
  } finally {
    rmSync(secretFile, { force: true })
  }
}

export async function clusterRunning({ root, dataDir }) {
  const { pgCtl } = pgBinaries(root)
  const result = await run(pgCtl, ['status', '-D', dataDir], { timeoutMs: 20_000 })
  return result.code === 0
}

/** Starts the cluster and waits until it accepts connections. */
export async function startCluster({ root, dataDir, port, logFile, log, onStarted }) {
  const { pgCtl, pgIsReady } = pgBinaries(root)

  if (await clusterRunning({ root, dataDir })) {
    log.info('postgres already running')
    return false
  }

  log.info(`starting postgres on 127.0.0.1:${port}`)
  const started = await run(
    pgCtl,
    ['start', '-D', dataDir, '-l', logFile, '-w', '-t', '60', '-o', startOptions(port)],
    { logFile, timeoutMs: 120_000 },
  )
  if (started.code !== 0) {
    throw new Error(`postgres did not start:\n${tailOf(started.output)}`)
  }
  // Told here, not when the readiness check passes: from this moment a server is
  // running that this run started, and a failure in the wait below must still
  // stop it. Otherwise a launcher that gave up would leave PostgreSQL holding
  // the data folder and the port.
  onStarted?.()

  for (let attempt = 0; attempt < 60; attempt += 1) {
    const ready = await run(pgIsReady, ['-h', '127.0.0.1', '-p', String(port)], { timeoutMs: 10_000 })
    if (ready.code === 0) {
      log.info('postgres is accepting connections')
      return true
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error('postgres started but never accepted a connection')
}

/**
 * Stops the cluster.
 *
 * `-m fast` is the mode a person would choose: open transactions are rolled
 * back, the data files are flushed, and the cluster comes back without a
 * recovery pass. That is the "shut down cleanly" half of the Stop shortcut.
 */
export async function stopCluster({ root, dataDir, log, assumeRunning = false }) {
  const { pgCtl } = pgBinaries(root)
  // When this run started the server, its own record is better evidence than a
  // fresh status check: a check that says "not running" while the server is up
  // (a stale pid file, a moment of confusion on Windows) would skip the stop and
  // leave it holding the data folder.
  if (!assumeRunning && !(await clusterRunning({ root, dataDir }))) return false
  log.info('stopping postgres')
  const result = await run(pgCtl, ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '60'], {
    timeoutMs: 90_000,
  })
  if (result.code !== 0) {
    log.warn(`postgres stop returned ${result.code}: ${tailOf(result.output, 5)}`)
    return false
  }
  return true
}

/**
 * One SQL statement, or a file of them, run as the superuser.
 *
 * psql reads the statement from a file rather than the command line: a password
 * with a quote in it is then just text, and nothing a person typed ends up in a
 * process list.
 */
export async function sql({ root, port, user, password, database = 'postgres', statements, logFile, vars }) {
  const { psql } = pgBinaries(root)
  const dir = mkdtempSync(join(tmpdir(), 'islamiya-sql-'))
  const file = join(dir, 'run.sql')
  writeFileSync(file, statements, { encoding: 'utf8', mode: 0o600 })
  try {
    // psql's own binding, read from the environment inside psql: a statement says
    // :'name' and the value never becomes part of the SQL text, so a quote in a
    // name cannot change the statement — and it never reaches the command line
    // either, where a process list would show it.
    const bindings = Object.entries(vars ?? {})
    const env = { ...process.env, PGPASSWORD: password }
    const prelude = bindings
      .map(([key]) => {
        env[`SHAHEEN_SQL_${key.toUpperCase()}`] = String(vars[key])
        return `\\getenv ${key} SHAHEEN_SQL_${key.toUpperCase()}`
      })
      .join('\n')
    writeFileSync(file, prelude === '' ? statements : `${prelude}\n${statements}`, { encoding: 'utf8', mode: 0o600 })

    const result = await run(
      psql,
      ['-h', '127.0.0.1', '-p', String(port), '-U', user, '-d', database, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-f', file],
      { env, logFile, timeoutMs: 120_000 },
    )
    if (result.code !== 0) {
      throw new Error(`psql failed:\n${tailOf(result.output)}`)
    }
    return result.output.trim()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * The two roles and the database, created once.
 *
 * The app connects as `shaheen_app`, which cannot update or delete the audit log;
 * migrations run as `shaheen_owner`. `CREATEDB` on the owner is what lets the
 * restore drill create its scratch database — the app's own backup screen says
 * so when it is missing.
 */
export async function ensureRolesAndDatabase({ root, port, superuser, superuserPassword, database, ownerPassword, appPassword, logFile, log }) {
  const connect = { root, port, user: superuser, password: superuserPassword, logFile }

  const roleExists = async (name) =>
    (await sql({ ...connect, statements: `SELECT 1 FROM pg_roles WHERE rolname = '${name}';` })) === '1'

  if (await roleExists('shaheen_owner')) {
    await sql({ ...connect, statements: `ALTER ROLE shaheen_owner WITH LOGIN CREATEDB PASSWORD '${ownerPassword}';` })
  } else {
    await sql({ ...connect, statements: `CREATE ROLE shaheen_owner WITH LOGIN CREATEDB PASSWORD '${ownerPassword}';` })
    log.info('created role shaheen_owner')
  }

  if (await roleExists('shaheen_app')) {
    await sql({ ...connect, statements: `ALTER ROLE shaheen_app WITH LOGIN PASSWORD '${appPassword}';` })
  } else {
    await sql({ ...connect, statements: `CREATE ROLE shaheen_app WITH LOGIN PASSWORD '${appPassword}';` })
    log.info('created role shaheen_app')
  }

  const databaseExists =
    (await sql({ ...connect, statements: `SELECT 1 FROM pg_database WHERE datname = '${database}';` })) === '1'
  if (!databaseExists) {
    await sql({ ...connect, statements: `CREATE DATABASE ${database} OWNER shaheen_owner;` })
    log.info(`created database ${database}`)
  }
}

export function connectionString({ user, password, port, database }) {
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${port}/${database}`
}
