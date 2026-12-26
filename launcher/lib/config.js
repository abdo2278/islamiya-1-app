/**
 * The one file a person may need to open: `config\\shaheen.json`.
 *
 * It holds the port the other PCs use, the database port and passwords, the two
 * signing keys and the backup folder. The first run writes it; nothing in it is
 * meant to be typed by hand, but it is plain JSON so a stuck installation can be
 * read and understood instead of guessed at.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const CONFIG_VERSION = 1

export function configPath(root) {
  return join(root, 'config', 'shaheen.json')
}

export function readConfig(root) {
  const path = configPath(root)
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function writeConfig(root, config) {
  const path = configPath(root)
  mkdirSync(dirname(path), { recursive: true })
  // Written beside the target and renamed over it: a machine that loses power
  // mid-write keeps the previous config instead of half of the new one.
  const temporary = `${path}.tmp`
  writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  renameSync(temporary, path)
}

/** Where the launcher leaves the control port, so the Stop shortcut can find it. */
export function controlPortPath(root) {
  return join(root, 'run', 'control.port')
}
