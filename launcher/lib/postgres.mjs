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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

/**
 * Starts the cluster, or says that it was already running.
 *
 * The two halves are deliberately separate. `pg_ctl start` is a launcher: it
 * starts the server and reports what happened, and on Windows it hands its own
 * console handles to `postgres.exe`. A wait for pg_ctl's output to close then
 * never ends even though pg_ctl is gone and the server is answering — the old
 * code turned that into "pg_ctl.exe did not finish within 120s" and tore down a
 * database that had in fact started. So pg_ctl's exit is read as a hint, and the
 * question that decides anything is asked of the server itself: does it accept a
 * connection on the port this install chose?
 *
 * @returns {Promise<'started'|'already-running'>} what this run is responsible for
 */
export async function startCluster({ root, dataDir, port, logFile, log, onStarted }) {
  const { pgCtl } = pgBinaries(root)

  if (await clusterRunning({ root, dataDir })) {
    log.info('postgres already running')
    return 'already-running'
  }

  log.info(`starting postgres on 127.0.0.1:${port}`)
  // Told before pg_ctl is even asked, not after it exits: from this moment a
  // server may exist because of this run, and a failure anywhere below has to
  // leave the machine as it was found. The launcher is the only live one when it
  // gets here (its control port is the lock), so nobody else owns that server.
  onStarted?.()

  const launched = await run(
    pgCtl,
    ['start', '-D', dataDir, '-l', logFile, '-w', '-t', '60', '-o', startOptions(port)],
    { logFile, timeoutMs: 90_000, waitFor: 'exit', onTimeout: 'resolve' },
  )
  if (launched.timedOut) {
    log.warn('pg_ctl did not exit; asking the server on the port instead of waiting for it')
  } else if (launched.code !== 0) {
    // Not fatal on its own: pg_ctl also reports a failure when the server came up
    // but the wait it does internally went wrong. The server decides below.
    log.warn(`pg_ctl start returned ${launched.code}: ${tailOf(launched.output, 5)}`)
  }

  if (await waitForServer({ root, port, log })) return 'started'

  throw new Error(
    'postgres did not accept a connection on 127.0.0.1:' +
      port +
      '\n' +
      (launched.timedOut
        ? 'pg_ctl start never exited.\n'
        : `pg_ctl start returned ${launched.code}:\n${tailOf(launched.output, 8)}\n`) +
      `last lines of ${logFile}:\n${logTail(logFile, 10)}`,
  )
}

/**
 * Whether the server on the port accepts a connection yet.
 *
 * Asked of the server every half second until it answers or the wait runs out.
 * This is the readiness signal; nothing else is.
 *
 * `ISLAMIYA_PG_READY_MS` shortens the wait for the failure-path test, so a case
 * that is meant to fail does not spend two minutes doing it. Nothing in a
 * release sets it.
 */
async function waitForServer({ root, port, log, timeoutMs = Number(process.env.ISLAMIYA_PG_READY_MS ?? 120_000) }) {
  const { pgIsReady } = pgBinaries(root)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const ready = await run(pgIsReady, ['-h', '127.0.0.1', '-p', String(port), '-q'], { timeoutMs: 10_000 })
      if (ready.code === 0) {
        log.info('postgres is accepting connections')
        return true
      }
    } catch {
      // A readiness check that could not run is the same as one that said no.
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

/** The last lines of a file, for an error message. Empty when it cannot be read. */
function logTail(file, lines) {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').slice(-lines).join('\n')
  } catch {
    return '(the log could not be read)'
  }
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
