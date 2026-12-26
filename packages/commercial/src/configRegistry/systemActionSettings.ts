import { join } from 'node:path'

/** Read switches per assembly. Flag parsing and write enforcement remain in writeControls. */
export function systemActionWriteSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    pgProposals: env.OC_SYSTEM_ACTIONS_PG_PROPOSALS,
    pgDarkOps: env.OC_SYSTEM_ACTIONS_PG_DARK_OPS,
    killSwitch: env.OC_SYSTEM_ACTIONS_WRITE_KILL_SWITCH,
    disabledDomains: env.OC_SYSTEM_ACTIONS_DISABLED_DOMAINS,
    disabledOps: env.OC_SYSTEM_ACTIONS_DISABLED_OPS,
  }
}

export const PROPOSAL_KEYRING_FILE_ENV = 'OC_SYSTEM_ACTION_KEYRING_FILE'
export const PROPOSAL_KEYRING_JSON_ENV = 'OC_SYSTEM_ACTION_KEYRING_JSON'

// File selection is authoritative: never touch inline material when a file is configured.
// Keep the file open, permission checks and all parsing inside the keyring loader.
export function proposalKeyringPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[PROPOSAL_KEYRING_FILE_ENV]?.trim()
}

export function inlineProposalKeyring(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[PROPOSAL_KEYRING_JSON_ENV]?.trim()
}

/** Defer the storage default when the operator has supplied a full path or a home override. */
export function connectorPolicyPath(home: () => string, env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENCLAUDE_ACTION_POLICY_PATH?.trim() || join(env.OPENCLAUDE_HOME?.trim() || home(), 'action-policy.yaml')
}
