import { spawn } from 'node:child_process'
import { join } from 'node:path'

// Both suites drive the real worker. Even its idle tick may flush the host task spool;
// policy holds and cutover grace must come from the fixture, not an active deployment.
export function leaseWorkerState(runDir: string) {
  return {
    OC_V5_LEASE_LOCK: join(runDir, 'lease-db.lock'),
    OC_V5_LEASE_WORKER_LOCK: join(runDir, 'lease-worker.lock'),
    OC_V5_SELFHOST_DEPLOY_LOCK: join(runDir, 'deploy.lock'),
    OC_V5_TASK_SPOOL_DIR: join(runDir, 'task-spool'),
    OC_V5_RELEASE_POLICY_CONTEXT: join(runDir, 'unresolved.json'),
    OC_V5_LEASE_CUTOVER_GRACE_FILE: join(runDir, 'grace'),
    OC_V5_SELFHOST_PREPARED_ROOT: join(runDir, 'prepared'),
  }
}

export function execAsync(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => {
      stdout += d
    })
    child.stderr.on('data', (d) => {
      stderr += d
    })
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}
