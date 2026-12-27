export function cursorAuthDirectory(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_V5_CURSOR_AUTH_DIR
}

export function cursorCredentialUids(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_V5_CURSOR_CREDENTIAL_UIDS
}

/** Only the credential mount falls back to the installation owner. */
export function cursorMountAllowlist(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_V5_CURSOR_CREDENTIAL_UIDS?.trim()
    ? env.OC_V5_CURSOR_CREDENTIAL_UIDS
    : env.OC_V5_CURSOR_OWNER_UID
}

export const BOX_EXEC_TARGET_UIDS_ENV = 'OC_BOX_EXEC_TARGET_UIDS'

/** An explicit empty list deliberately overrides the credential-mount policy. */
export function boxExecAllowlist(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env[BOX_EXEC_TARGET_UIDS_ENV]
  return explicit !== undefined ? explicit : cursorMountAllowlist(env)
}

export function boxWebAllowlist(
  key: 'OC_BOX_GPT_WEB_ALLOWED_UIDS',
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env[key]
}

export const CURSOR_SETTLE_SURCHARGE_ENV = 'COMMERCIAL_CURSOR_SETTLE_SURCHARGE_MULTIPLIER'

/** Capture at pricing entry, but never inspect the override for an unrelated
 * model or when a settle plan already has a captured value. */
export function cursorSurchargeInputs(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { get [CURSOR_SETTLE_SURCHARGE_ENV]() { return env[CURSOR_SETTLE_SURCHARGE_ENV] } }
}
