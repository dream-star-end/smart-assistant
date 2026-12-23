// One executable bootstrap for the installed gateway and the developer loader.
// Delay imports until profile setup: storage resolves some paths at module load.
import fs from 'node:fs'
import path from 'node:path'
import { prepareDesktopGatewayProfile } from '../src/host/desktopGatewayProfile.mjs'
import { StartupExit, desktopExecutionReceipt, desktopStartupFailure } from '../src/host/desktopExecution.mjs'

function unavailable(exitCode) {
  const failure = desktopStartupFailure(exitCode)
  console.error('[clarvy-desktop-gateway]', failure.code)
  process.exit(exitCode)
}

async function main() {
  const env = process.env
  let config
  try {
    if (!path.isAbsolute(env.OPENCLAUDE_HOME || '')) throw new Error('Missing account profile')
    config = prepareDesktopGatewayProfile(env)
    const sessions = path.join(env.OPENCLAUDE_DEFAULT_WORKSPACE, 'sessions')
    fs.mkdirSync(sessions, { recursive: true, mode: 0o700 })
    if (!fs.lstatSync(sessions).isDirectory()) throw new Error('Invalid sessions directory')
    fs.rmdirSync(fs.mkdtempSync(path.join(sessions, '.preflight-')))
  } catch { unavailable(StartupExit.WORKSPACE) }

  const { ModelAuthorityConsumer } = await import('../../../packages/gateway/src/modelAuthority.ts')
  const authority = ModelAuthorityConsumer.fromEnv(env)
  if (!authority.enabled || !authority.required) unavailable(StartupExit.AUTHORITY)
  const { writeConfig } = await import('../../../packages/storage/src/index.ts')
  try { await writeConfig(config) } catch { unavailable(StartupExit.WORKSPACE) }

  const { verifyDesktopNativeToolContext } = await import('../../../packages/gateway/src/learningContextBuilder.ts')
  try {
    await verifyDesktopNativeToolContext({ workspaceDir: env.OPENCLAUDE_DEFAULT_WORKSPACE, config })
  } catch { unavailable(StartupExit.TOOLS) }

  const { createGateway } = await import('../../../packages/gateway/src/index.ts')
  const gw = await createGateway({ desktopExecution: desktopExecutionReceipt(env.OC_DESKTOP_BOOT_ID) })
  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    try { await gw.shutdown?.(false) } finally { process.exit(0) }
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  process.parentPort?.on?.('close', shutdown)
  await gw.start()
}

main().catch((err) => {
  console.error('[clarvy-desktop-gateway] startup failed:', err?.code || err?.name || 'unknown')
  process.exit(1)
})
