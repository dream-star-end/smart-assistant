// Immutable entry point for isolated app-servers only. Exit 0 is a signed
// permit, 2 an explicit denial. System onFailure=block covers crashes/timeouts.
import { managedHookSettings } from '../gatewayRuntimeSettings.js'
import { requestManagedSpawn } from './codexManagedWire.js'

async function approved(env: NodeJS.ProcessEnv): Promise<boolean> {
  const key = env.OC_CODEX_ADMISSION_PUBLIC
  if (!key) return false
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 256 * 1024) return false
    chunks.push(chunk)
  }
  return requestManagedSpawn(key, JSON.parse(Buffer.concat(chunks).toString('utf8')))
}

approved(managedHookSettings()).catch(() => false).then(ok => {
  if (!ok) process.stderr.write('managed-access-denied\n')
  process.exitCode = ok ? 0 : 2
})
