import { createPublicKey, randomBytes, verify } from 'node:crypto'
import { createConnection } from 'node:net'

export const managedCommand = '/usr/local/bin/node /opt/openclaude/packages/gateway/dist/engine/codexManagedHook.js'
export const maxFrame = 4096
export const endpoint = (key: string) => '\0oc-codex-' + key

/** Never forward instructions, the tool result, cwd contents or environment.
 * Every extra argument (including model, role, fork controls) fails closed. */
export function spawnCall(p: Record<string, unknown> | null): p is Record<string, unknown> & { tool_use_id: string } {
  if (p?.hook_event_name !== 'PreToolUse' || p.tool_name !== 'collaborationspawn_agent' ||
      typeof p.tool_use_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(p.tool_use_id) ||
      'agent_id' in p || 'agent_type' in p) return false
  const a = p.tool_input as Record<string, unknown>
  return !!a && typeof a === 'object' && !Array.isArray(a) && a.fork_turns === 'none' &&
    typeof a.task_name === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(a.task_name) &&
    typeof a.message === 'string' && !!a.message.trim() &&
    Object.keys(a).every(k => k === 'task_name' || k === 'message' || k === 'fork_turns')
}

/** The environment carries only the public verification key. Even a socket
 * rebound after gateway exit cannot mint or replay a signed allow. This does
 * not authenticate arbitrary same-uid clients: a private process namespace is
 * still mandatory. The address and the hook input are never an entitlement. */
export async function requestManagedSpawn(key: string, raw: unknown): Promise<boolean> {
  if (!/^[\w-]{59}$/.test(key)) return false
  const p = raw as Record<string, unknown>
  if (!spawnCall(p)) return false
  const { session_id, turn_id, cwd, model, hook_event_name, tool_name, tool_use_id } = p
  const { task_name } = p.tool_input as Record<string, unknown>
  const frame = Buffer.from(JSON.stringify({
    nonce: randomBytes(24).toString('hex'),
    call: { session_id, turn_id, cwd, model, hook_event_name, tool_name, tool_use_id,
      tool_input: { task_name, fork_turns: 'none', message: 'present' } },
  }))
  if (frame.length > maxFrame) return false
  const publicKey = createPublicKey({ key: Buffer.from(key, 'base64url'), format: 'der', type: 'spki' })
  if (publicKey.asymmetricKeyType !== 'ed25519') return false
  return new Promise<boolean>(resolve => {
    const socket = createConnection(endpoint(key))
    const timer = setTimeout(() => socket.destroy(), 1800)
    const bytes: Buffer[] = []
    socket.once('error', () => socket.destroy())
    socket.once('close', () => { clearTimeout(timer); resolve(false) })
    socket.on('data', chunk => {
      if (socket.bytesRead > 64) socket.destroy()
      else bytes.push(chunk)
    })
    socket.once('end', () => {
      const signature = Buffer.concat(bytes)
      resolve(signature.length === 64 && verify(null, frame, publicKey, signature))
    })
    socket.end(frame)
  })
}
