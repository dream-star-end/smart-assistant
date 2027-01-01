import { extractChatGptAccountId } from './extractAccountId.js'

// The caller verifies the binding and owns the token buffer. Do not carry
// account-specific routing hints across either a handoff or a fresh projection.
export function projectBoundCodexHeaders(headers: Headers, token: Buffer): boolean {
  const credential = token.toString('utf8')
  const workspace = extractChatGptAccountId(credential)
  if (!workspace || !/^[a-zA-Z0-9_-]{1,128}$/.test(workspace)) return false
  headers.set('authorization', `Bearer ${credential}`)
  headers.set('chatgpt-account-id', workspace)
  for (const name of ['openai-project','openai-organization','x-codex-turn-state','x-codex-routing-hint']) {
    headers.delete(name)
  }
  return true
}
