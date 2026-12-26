# Islamiya 1 — Windows packaging

The Al-Islamiya cold-storage system (`abdo2278/shaheen-cold-storage`) as one
folder on one Windows PC: a launcher, PostgreSQL inside it, Node inside it, and
a shortcut on the other PCs.

Nothing is installed. No administrator rights, no Windows service, no Docker, no
terminal. Double-click `Start-Islamiya1.vbs`, and the program creates its
database, updates the tables, starts itself, opens the browser, and keeps running
in the background.

## What this repository is, and is not

It holds the **packaging layer only**: the launcher, the first-run setup page,
the status page, the shortcut helpers, the build scripts and the Arabic guide.

The application code stays in `shaheen-cold-storage` and is not copied here as
source. `npm run sync` copies its **build output** (`dist/`, `dist-web/`,
`package.json`, `package-lock.json`) into `app/` and records the commit it came
from in `app/APP-BUILD.json`. That is the whole anti-drift mechanism:

- the copy is deleted before it is made, so a file removed in the app repo cannot
  survive here;
- every release zip carries `RELEASE.json` with the app commit, so a build can
  always be traced back to the code that produced it;
- `npm run sync -- --build` runs the app's own `npm run build` and
  `npm run build:web` first, so a stale build cannot be packed by accident.

## Build a release

On a Windows machine with Node 22 and npm (the app's native module, argon2, is
installed for the platform it is built on):

```powershell
git clone https://github.com/abdo2278/islamiya-1-app
git clone https://github.com/abdo2278/shaheen-cold-storage

cd shaheen-cold-storage
npm install
npm run build
npm run build:web

cd ..\islamiya-1-app
npm run sync -- --app-repo ..\shaheen-cold-storage
npm run fetch:node                      # node.exe for the target PCs (~60 MB)
npm run fetch:postgres                  # PostgreSQL 17 portable binaries (~390 MB)
npm run make:release                    # release\Islamiya1\ + the zip
```

`npm run fetch:postgres -- --from F:\pgsql` copies the portable PostgreSQL
already on the machine instead of downloading it again. That path is gated: the
binaries must answer `--version` with major 17, and they are recorded as
unpinned, so `make-release` refuses them unless you pass
`--allow-unpinned-postgres`.

### Pins

Three hashes are pinned in the scripts and checked on every run, not only on the
first download:

| file | pin | source |
|---|---|---|
| `node-v22.24.0-win-x64.zip` | `4263b6f7…e3366` | nodejs.org `SHASUMS256.txt` |
| `node.exe` inside it | `f691be79…ca825` | extracted from that zip |
| `postgresql-17.12-1-windows-x64-binaries.zip` | `a2cd8a77…e4a04c` | the `.sha256` EDB publishes beside it |

A `vendor/node.exe` that does not match is refused with both hashes printed.
`fetch-postgres` writes `vendor/pgsql/PGSQL-SOURCE.json` (source, version, hashes
of the shipped binaries); `make-release` re-checks every one of them before it
copies and again after, and puts the pins into `RELEASE.json` as `pins`, so a
shipped binary can be traced to the published artefact rather than to a folder.

`npm run check` is the smoke test for the launcher's own two servers; it runs on
any platform and needs no database.

`node scripts/check-boot.mjs` runs the launcher itself against fake `initdb`,
`pg_ctl`, `pg_isready`, `psql`, a fake password module and a fake API, to prove
the paths that only fail in the field:

- **a** a PostgreSQL this run started is stopped again when the readiness wait fails;
- **b** a killed API is not respawned while the start is still being resolved;
- **c** stopping a process takes its children with it;
- **d** a restart pressed inside the supervisor's three-second window starts one
  API, not two (remove the guard in `superviseApi` and this case fails with three);
- **e** the setup page applies the app's own password rule before anything is
  written, then a good password carries the whole start through to "running".

`make-release` copies the app out of the app repo on every run (`--skip-sync` to
stop that, and then it says what it is shipping).

## The release folder

```
Islamiya1\
  Start-Islamiya1.vbs        double-click: start (no window)
  Stop-Islamiya1.vbs         stop the API, then PostgreSQL with -m fast
  START-HERE.html            the Arabic guide, opens in the browser
  app\                       built server (dist) + web (dist-web) + prod modules
  launcher\                  main.mjs, lib\, pages\ (setup and status pages)
  runtime\node.exe           Node 22, so the PC installs nothing
  pgsql\                     PostgreSQL 17 binaries
  tools\                     Add-Autostart.vbs, Remove-Autostart.vbs
  share\                     Client-Shortcut.vbs + the generated .url: the ONLY folder to share
  CHECKSUMS.txt              sha256 of the app build, node.exe and the PostgreSQL binaries
  docs\                      START-HERE.html, AR-SETUP.md
  config\                    written on first run: ports, DB passwords, keys
  data\                      the PostgreSQL cluster
  logs\                      launcher.log, api.log, postgres.log
  client\Islamiya1.url       regenerated on every start with the host's address
                             (also written into share\, and into the config's shareDir)
  var\                       uploads and nightly backups
```

## What the launcher does

1. First run: the setup page in the browser (port, admin account, backup folder),
   then everything below by itself.
2. `initdb` into `data\` if the cluster is not there.
3. Start PostgreSQL on `127.0.0.1` on its own port (5433 unless taken), with the
   superuser password from the config.
4. Create `shaheen_owner` (CREATEDB, for the restore drill) and `shaheen_app`,
   create the database, run `db/migrate.js` and `db/grants.js`.
5. Create the admin account on a first run.
6. Start the API on `127.0.0.1`, wait for `/health`, then start the web server.
7. Write `client\Islamiya1.url`, open the app, and stay in the background.

The web server is the Caddy replacement: it serves `dist-web`, falls back to
`index.html` for app routes, and proxies `/api` and `/health` to the API with
`X-Forwarded-For`, so the login rate limit counts PCs rather than the whole
workshop. The API itself only listens on the loopback address.

The launcher restarts the API if it dies, and gives up loudly (status page, log
tail) after five restarts in ten minutes instead of looping.

## Choices worth knowing

- **No change to the app.** Everything the launcher needs, the app already
  reads from its environment: `DATABASE_URL`, `JWT_SECRET`, `PG_DUMP_PATH`,
  `CHROME_BIN`, `BACKUP_COPY_DIR`. One variable matters and is set explicitly:
  `COOKIE_SECURE=false`, because the workshop talks plain HTTP on its own network
  and a Secure cookie would never come back.
- **Ports are chosen, not typed.** 8080 for the web, 3100 for the API, 5433 for
  PostgreSQL; if one is busy the next free one is used and the config records it.
- **Auto-start is per user**: a shortcut in that user's Startup folder, pointing
  at `wscript.exe Start-Islamiya1.vbs /quiet`. No service, no elevation.
- **Windows Firewall**: the first start asks whether to allow the program on the
  network. It must be allowed on private networks, or the other PCs cannot reach
  it. A non-admin account may not be able to create that rule; IT can.
- **Shutdown**: `Stop-Islamiya1.vbs` asks for the API's process tree to stop and
  waits for it (forced after eight seconds), then stops PostgreSQL with
  `pg_ctl stop -m fast`: open transactions roll back and the next start needs no
  recovery pass. A power cut is still safe, just slower.
- **A failed start is undone.** If any step throws, the launcher stops the API
  and PostgreSQL if this run started it, so nothing is left holding a port or a
  data folder, and the config stays so the next attempt reuses the same
  credentials. The admin step is idempotent: if the account exists it gets the
  password from the setup page, hashed by the app's own hasher.
- **Nothing client-supplied is trusted.** The proxy deletes any incoming
  `X-Forwarded-*` and sets them from the socket, so a PC on the LAN cannot choose
  the address the login rate limit counts.
- **`running` means the port is held.** The launcher reports the program as
  running only after the web server's `listening` event.
- **What goes on the share**: `share\` and nothing else. `config\` holds the
  database passwords and the signing keys, and `data\` is the database.

## Status

Built and reviewed on Linux; **nothing here has been run on Windows yet**. The
launcher's web server, proxy and both pages are covered by `npm run check`. The
Windows-specific parts — `initdb`, `pg_ctl`, the Startup shortcut, the VBS
helpers, the firewall prompt — are the first thing to try on the workshop PC.

See `docs/AR-SETUP.md` (Arabic) for the operator's guide.
