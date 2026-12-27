import { createHash } from 'node:crypto'
import type { CodexTurnProgram } from '../engine/codexTurnProgram.js'

type Read = (path: string, limit: number) => Promise<Buffer>
const DIST = '/opt/openclaude/packages/gateway/dist'
const DIR = '/run/oc/platform/turn-generations'
const MAX = 2 * 1024 * 1024
const SHA = /^[0-9a-f]{64}$/
const HEADER = /^\/\/ oc-turn-execution-v1 ([0-9a-f]{64}) [0-9a-f]{64}\n\/\/ oc-codex-attempt-v1 ([0-9a-f]{64}) ([0-9a-f]{64}) ([a-zA-Z0-9+/=]+)\n/
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function unpack(bytes: Buffer, abi: string) {
  const header = HEADER.exec(bytes.subarray(0, 24 * 1024).toString('utf8'))
  if (!header || header[1] !== abi) return
  const code = Buffer.from(header[4], 'base64')
  if (!code.length || code.length > 16 * 1024 || code.toString('base64') !== header[4] || hash(code) !== header[3]) return
  // This is a signed-release subset, not a general import or host API.
  if (/\b(?:import|require|process|globalThis|global|eval|Function|fetch|module|Buffer|__dirname|__filename)\b/.test(code.toString())) return
  return { port: header[2], digest: header[3], code }
}

export interface AttemptModule {
  digest: string
  load(): Promise<CodexTurnProgram>
}

// Only the immutable boot artifact can identify this runner's attempt port.
// Never resolve imports from the incompatible turn graph, nor a filename
// from the header. Give the sealed ESM slot a separate namespace per program.
export function codexPortVerifier(read: Read, link: (path: string, bytes: Buffer) => Promise<unknown>) {
  let previous: { key: string; result?: AttemptModule } | undefined
  return async (base: string, target: string, digest: string): Promise<AttemptModule | undefined> => {
    if (!SHA.test(base) || !SHA.test(target) || !SHA.test(digest)) return
    const key = base + target + digest
    if (previous?.key === key) return previous.result
    const local = unpack(await read(DIST + '/turn-core.mjs', MAX), base)
    if (!local) { previous = { key }; return }
    const bytes = await read(DIR + '/' + digest + '.mjs', MAX)
    if (hash(bytes) !== digest) throw new Error('invalid turn artifact digest')
    const next = unpack(bytes, target)
    if (!next || next.port !== local.port || next.digest === local.digest) {
      previous = { key }
      return
    }
    const result: AttemptModule = {
      digest: next.digest,
      async load() {
        const mod = await link(DIR + '/' + next.digest + '.codex.mjs', next.code)
        const program = (mod as { codexTurnProgram?: CodexTurnProgram })?.codexTurnProgram
        if (typeof program?.complete !== 'function' || typeof program.images !== 'function') {
          throw new Error('invalid Codex attempt program')
        }
        return program
      },
    }
    previous = { key, result }
    return result
  }
}
