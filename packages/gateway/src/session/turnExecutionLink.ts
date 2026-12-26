import { createHash } from 'node:crypto'

const SHA = /^[0-9a-f]{64}$/
const HEADER = /^\/\/ oc-turn-execution-v1 ([0-9a-f]{64}) ([0-9a-f]{64})\n/
const DIST = '/opt/openclaude/packages/gateway/dist'
const DIR = '/run/oc/platform/turn-generations'
const MAX = 2 * 1024 * 1024
type Read = (path: string, limit: number) => Promise<Buffer>

function proof(bytes: Buffer, abi: string): string | undefined {
  const match = HEADER.exec(bytes.subarray(0, 160).toString('utf8'))
  return match?.[1] === abi ? match[2] : undefined
}

// Never trust a candidate's own assertion that it supports an earlier ABI.
// Its code digest must bind its own full ABI and the independent port proof,
// which the running gateway obtains separately from its boot mount.
export function executionLinkVerifier(read: Read) {
  let prior: { base: string; target: string; digest: string; accepted: boolean } | undefined
  return async (base: string, target: string, digest: string): Promise<boolean> => {
    if (!SHA.test(base) || !SHA.test(target) || !SHA.test(digest) || base === target) return false
    if (prior?.base === base && prior.target === target && prior.digest === digest) return prior.accepted
    const local = proof(await read(DIST + '/turn-core.mjs', MAX), base)
    if (!local) return false
    const candidate = await read(joinArtifact(digest), MAX)
    if (createHash('sha256').update(candidate).digest('hex') !== digest) return false
    const accepted = proof(candidate, target) === local
    prior = { base, target, digest, accepted }
    return accepted
  }
}

function joinArtifact(digest: string): string {
  return DIR + '/' + digest + '.mjs'
}
