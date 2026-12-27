/**
 * A seed can outlive a single DB turn. Pin its input source before the await
 * but never cache a decoded key, pre-read the owner or serialize the key.
 * Review and verification require only the KMS input; the installation's
 * flavor must be proven separately against the original source.
 */
export function pluginSigningInputs(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.defineProperty({}, 'OPENCLAUDE_KMS_KEY', {
    get: () => env.OPENCLAUDE_KMS_KEY,
  })
}

export function pluginSeedInputs(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.defineProperty(pluginSigningInputs(env), 'OPENCLAUDE_PLATFORM_OWNER_USER_ID', {
    get: () => env.OPENCLAUDE_PLATFORM_OWNER_USER_ID,
  })
}

/** One owner parser for all official plugin seeds. An explicit empty setting
 * still requests the domain's existing listing/admin fallback. */

export function configuredPluginOwner(env: NodeJS.ProcessEnv): number | null {
  const raw = env.OPENCLAUDE_PLATFORM_OWNER_USER_ID
  if (raw === undefined || raw === '') return null
  if (!/^\d{1,16}$/.test(raw)) throw new Error('OPENCLAUDE_PLATFORM_OWNER_USER_ID is invalid')
  const ownerUserId = Number(raw)
  if (!Number.isSafeInteger(ownerUserId) || ownerUserId <= 0)
    throw new Error('OPENCLAUDE_PLATFORM_OWNER_USER_ID is invalid')
  return ownerUserId
}
