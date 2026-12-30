import { createHash } from 'node:crypto'
import { compileFunction } from 'node:vm'
import type { EngineDriver } from './turnDriverPort.js'

const MAX = 2 * 1024 * 1024
const SHA = /^[0-9a-f]{64}$/
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
type Read = (path: string, limit: number) => Promise<Buffer>

function unpack(bytes: Buffer, abi: string) {
  if (!bytes.subarray(0, 160).toString('latin1').startsWith(`// oc-turn-execution-v1 ${abi} `)) return
  const marker = Buffer.from('\n// oc-engine-driver-v1 ')
  const start = bytes.lastIndexOf(marker)
  if (start < 0) return
  const tail = bytes.subarray(start + marker.length, start + marker.length + 22400).toString('latin1')
  const fields = /^([0-9a-f]{64}) ([0-9a-f]{64}) ([A-Za-z0-9+/]{1,21846}={0,2})\n\/\/ oc-factory-v1 /.exec(tail)
  if (!fields) return
  const code = Buffer.from(fields[3]!, 'base64')
  if (!code.length || code.length > 16384 || code.toString('base64') !== fields[3] || hash(code) !== fields[2]) return
  return { port: fields[1], identity: fields[2]!, code }
}

export type VerifiedDriver = { driver: EngineDriver; identity: string; digest: string; starts: number; requests: number }

// Like turnFactory this is trusted release code, NOT a sandbox for plugins.
// No native loader, candidate module graph, boot namespace or dynamic URL.
export function driverVerifier(read: Read) {
  return async (base: string, target: string, digest: string): Promise<VerifiedDriver | undefined> => {
    if (!SHA.test(base) || !SHA.test(target) || !SHA.test(digest)) return
    const local = unpack(await read('/opt/openclaude/packages/gateway/dist/turn-core.mjs', MAX), base)
    if (!local) return
    const bytes = await read(`/run/oc/platform/turn-generations/${digest}.mjs`, MAX)
    if (hash(bytes) !== digest) throw new Error('invalid engine driver artifact')
    const next = unpack(bytes, target)
    if (!next || local.port !== next.port) return
    const implementation = compileFunction(next.code.toString(), [], {
      filename: `oc-engine-driver-${next.identity}.js`,
    })() as EngineDriver
    if (typeof implementation?.run !== 'function' || typeof implementation.dispatch !== 'function') {
      throw new Error('invalid engine driver')
    }
    const receipt: VerifiedDriver = {
      identity: next.identity, digest, starts: 0, requests: 0,
      driver: {
        run(port) {
          receipt.starts++
          return implementation.run(port)
        },
        dispatch(port) {
          implementation.dispatch({
            ...port,
            submit() {
              const run = port.submit()
              if (run) receipt.requests++
              return run
            },
          })
        },
      },
    }
    return receipt
  }
}
