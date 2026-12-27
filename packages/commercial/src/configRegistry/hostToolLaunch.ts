/**
 * Fixed host-tool launchers. The child inherits the host's PATH, locale and CLI
 * configuration as before, with its own credential override. No env or secret
 * is returned, serialized into command arguments, or installed in the parent.
 */
import { spawn } from 'node:child_process'

export function spawnPinnedHostBootstrap(
  input: { sshHost: string; sshPort: number; sshUser: string; sshPassword: string },
  knownHostsPath: string,
) {
  return spawn(
    'sshpass',
    [
      '-e',
      '/usr/bin/ssh',
      '-F',
      'none',
      '-T',
      '-p',
      String(input.sshPort),
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      `UserKnownHostsFile=${knownHostsPath}`,
      '-o',
      'PreferredAuthentications=password,keyboard-interactive',
      '-o',
      'PubkeyAuthentication=no',
      '-o',
      'ConnectTimeout=8',
      `${input.sshUser}@${input.sshHost}`,
      'sh -eu',
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, SSHPASS: input.sshPassword },
    },
  )
}

interface SitePgTarget {
  adminPgHost: string
  adminPgPort: number
  adminPgUser: string
  adminPgPassword: string
}

export function spawnSiteDump(pg: SitePgTarget, dbName: string) {
  return spawn(
    'pg_dump',
    [
      '--format=custom',
      '--compress=6',
      '--no-owner',
      '--no-privileges',
      '-h',
      pg.adminPgHost,
      '-p',
      String(pg.adminPgPort),
      '-U',
      pg.adminPgUser,
      dbName,
    ],
    {
      env: { ...process.env, PGPASSWORD: pg.adminPgPassword },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
}

export function spawnSiteRestore(pg: SitePgTarget, dbName: string, fresh = false) {
  return spawn(
    'pg_restore',
    [
      ...(fresh ? ['--no-tablespaces'] : ['--clean', '--if-exists']),
      '--no-owner',
      '--no-privileges',
      '--exit-on-error',
      '-h',
      pg.adminPgHost,
      '-p',
      String(pg.adminPgPort),
      '-U',
      pg.adminPgUser,
      '-d',
      dbName,
    ],
    {
      env: { ...process.env, PGPASSWORD: pg.adminPgPassword },
      stdio: ['pipe', 'ignore', 'pipe'],
    },
  )
}
