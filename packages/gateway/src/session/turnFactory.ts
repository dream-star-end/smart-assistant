// A release factory is trusted application code, not a sandbox for user code.
// Its source comes ONLY from the sealed, digest-verified turn artifact. The
// module loader checks the execution ABI before calling this code. No runtime
// path resolution, plugin loader, user parameters, or candidate dependency map.
import { compileFunction } from 'node:vm'
import { createHash } from 'node:crypto'

type Bindings = Readonly<Record<string, object>>
const marker = Buffer.from('\n// oc-factory-v1 ')
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export function reclaimableTurnFactory(bytes: Buffer, digest: string, boot: () => Promise<unknown>) {
  const pos = bytes.lastIndexOf(marker)
  if (pos < 0) return
  if (hash(bytes) !== digest) throw new Error('unverified turn artifact')
  const tail = bytes.subarray(pos + marker.length).toString('latin1')
  const fields = /^([a-f0-9]{64}) ([A-Za-z0-9+/]+={0,2})\n$/.exec(tail)
  if (!fields) throw new Error('invalid turn factory')
  const code = Buffer.from(fields[2]!, 'base64')
  if (fields[2] !== code.toString('base64') || hash(code) !== fields[1]) throw new Error('invalid turn factory digest')
  const identity = fields[1]!
  return {
    identity,
    async instantiate(): Promise<unknown> {
      const bindings = (await boot() as { turnHostBindings?: Bindings })?.turnHostBindings
      if (!bindings || !Object.isFrozen(bindings)) return undefined
      // Compile in the same realm as the host: no proxy around Error classes,
      // AbortSignal, runner instances, leases, or the session's object identity.
      const factory = compileFunction(code.toString('utf8'), ['module', 'exports', 'require'], {
        filename: 'oc-turn-' + identity + '.cjs',
      })
      const local = { exports: {} }
      const missing = new Error('turn dependency not in boot bindings')
      try {
        factory(local, local.exports, (key: string) => {
          if (!Object.hasOwn(bindings, key)) throw missing
          return bindings[key]
        })
      } catch (error) {
        // Generated prologue resolves *all* bindings before any user of those
        // bindings runs. Only a missing key may use the native compatibility
        // path. Never evaluate a failed initializer twice.
        if (error === missing) return undefined
        throw error
      }
      return local.exports
    },
  }
}
