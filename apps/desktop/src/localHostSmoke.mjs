import { BUNDLED_GATEWAY_REL_PATH, resolveBundledGatewayEntry } from './host/gatewayProcess.mjs'

/**
 * Verify that the packaged bundled desktop gateway entry (`dist/desktop-gateway/index.mjs`)
 * exists and is resolvable (including `app.asar.unpacked`).
 */
export function verifyPackagedGatewayEntry({
  resolveGatewayEntry = resolveBundledGatewayEntry,
  baseDir,
  env = process.env,
  resourcesPath = process.resourcesPath,
} = {}) {
  const resolved = resolveGatewayEntry({ baseDir, env, resourcesPath })
  if (!resolved?.entryPath) {
    const searched = Array.isArray(resolved?.searched) ? resolved.searched.join(', ') : BUNDLED_GATEWAY_REL_PATH
    const err = new Error(`bundled desktop gateway missing (${BUNDLED_GATEWAY_REL_PATH}); searched: ${searched}`)
    err.code = 'GATEWAY_ENTRY_MISSING'
    throw err
  }
  return resolved
}

/**
 * Packaged smoke: verify bundled desktop gateway entry (in Electron packaged runs
 * or when `requireBundledGateway: true`), fork Host via the injected supervisor
 * factory, wait for IPC `ready` (or hello-ok), then stop. Exit 0 only if Host answered.
 */
export async function runLocalHostSmoke({
  createSupervisor,
  timeoutMs = 20_000,
  now = () => Date.now(),
  requireBundledGateway = Boolean(process.versions && typeof process.versions.electron === 'string' && process.versions.electron),
  resolveGatewayEntry = resolveBundledGatewayEntry,
  baseDir,
  env = process.env,
  resourcesPath = process.resourcesPath,
} = {}) {
  if (typeof createSupervisor !== 'function') {
    throw new TypeError('createSupervisor required')
  }
  if (requireBundledGateway) {
    verifyPackagedGatewayEntry({ resolveGatewayEntry, baseDir, env, resourcesPath })
  }
  let ready = false
  const supervisor = createSupervisor({
    onMessage(raw) {
      if (!raw || typeof raw !== 'object') return
      if (raw.type === 'ready' || raw.type === 'hello-ok') ready = true
    },
  })
  await supervisor.start()
  const deadline = now() + timeoutMs
  while (!ready && now() < deadline) {
    await new Promise((r) => setTimeout(r, 25))
  }
  try {
    await supervisor.stop()
  } catch {
    /* */
  }
  if (!ready) {
    const err = new Error('host did not send ready')
    err.code = 'HOST_SMOKE_TIMEOUT'
    throw err
  }
  return 0
}
