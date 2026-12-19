import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
export const HARNESS_SCRIPTS = path.join(REPO_ROOT, 'scripts/harness-gate')
export const GOVERNOR_SH = path.join(HARNESS_SCRIPTS, 'oc-governor.sh')
export const AUDIT_SH = path.join(HARNESS_SCRIPTS, 'agent-audit-approval.sh')
export const SYNC_REFEREE_SH = path.join(HARNESS_SCRIPTS, 'sync-referee.sh')
export const INSTALL_SH = path.join(HARNESS_SCRIPTS, 'install-host-control-plane.sh')

export function runBash(
  script: string,
  args: string[],
  envOverrides: NodeJS.ProcessEnv = {},
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      OC_INSTALL_SKIP_CHOWN: '1',
      ...envOverrides,
    },
  })
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
  }
}
