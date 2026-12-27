/** Node-only bridge resource and runner attestation. Master, Egress and
 * the container must verify the same bytes without loading an engine. */
import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export type BoxCcRunner = 'p' | 'interactive'

/** The runner named in the bridge's env (`OC_BOX_CC_RUNNER`, always `interactive` from
 * stripBoxCcParentAuth). The bridge refuses anything else: a Box login never serves a
 * product turn through `claude -p` (operator rule 2026-10-11). */
export function boxCcRunnerFromEnv(env: NodeJS.ProcessEnv): BoxCcRunner {
  return env.OC_BOX_CC_RUNNER === 'interactive' ? 'interactive' : 'p'
}

const FORBIDDEN_CC_PRINT_FLAGS = new Set([
  '-p',
  '--print',
  '--input-format',
  '--output-format',
  '--include-partial-messages',
  '--replay-user-messages',
])

/**
 * OCV5-721 three-layer hard gate preventing remote `cc` (Claude Code) from ever
 * degrading to `claude -p` print mode:
 * 1) `OC_BOX_CC_RUNNER` must be `'interactive'`.
 * 2) `argv` must not contain `-p`, `--print`, `--input-format`, or `--output-format`.
 * 3) `modSha256` must be a 64-hex digest matching `expectedModSha256` (if provided),
 *    and any `sessionProof` must carry `isInteractive === true`.
 */
export function assertRemoteCcInteractiveRunner(input: {
  env: NodeJS.ProcessEnv
  argv: readonly string[]
  modSha256: string
  expectedModSha256?: string
  sessionProof?: { isInteractive?: boolean }
}): void {
  if (boxCcRunnerFromEnv(input.env) !== 'interactive') {
    throw new Error('REMOTE_CC_PRINT_MODE_FORBIDDEN: OC_BOX_CC_RUNNER must be interactive')
  }
  for (const token of input.argv) {
    const flag = token.split('=')[0] ?? token
    if (FORBIDDEN_CC_PRINT_FLAGS.has(flag)) {
      throw new Error(`REMOTE_CC_PRINT_MODE_FORBIDDEN: flag ${flag} is forbidden on remote cc`)
    }
  }
  if (!/^[a-f0-9]{64}$/.test(input.modSha256)) {
    throw new Error('REMOTE_CC_BRIDGE_MOD_INVALID')
  }
  if (input.expectedModSha256 && input.modSha256 !== input.expectedModSha256) {
    throw new Error('REMOTE_CC_BRIDGE_MOD_DIGEST_MISMATCH')
  }
  if (input.sessionProof && input.sessionProof.isInteractive !== true) {
    throw new Error('REMOTE_CC_INTERACTIVE_PROOF_REQUIRED')
  }
}

export interface BoxBridgeMod {
  /** published path -> base64 bytes */
  files: Record<string, string>
  sha256: string
  hostPy: string
}

/** Same digest as host.py `mod_digest`: the host refuses a mod that differs. */
export function boxBridgeModDigest(files: Record<string, Buffer>): string {
  const h = createHash('sha256')
  for (const rel of Object.keys(files).sort()) {
    const data = files[rel]!
    h.update(Buffer.from(`${rel}\0${data.length}\0`, 'utf8'))
    h.update(data)
  }
  return h.digest('hex')
}

export function boxBridgeModRoot(): string {
  return resolve(fileURLToPath(import.meta.url), '..', '..', '..', 'box-bridge-mod')
}

export function skipBoxBridgeFile(rel: string, name: string): boolean {
  return rel.startsWith('.claude-plugin/types') || name.endsWith('.test.ts') || name === 'tsconfig.json'
}

export function boxBridgeAssets(raw: Record<string, Buffer>): Omit<BoxBridgeMod, 'hostPy'> {
  if (!raw['.claude-plugin/plugin.json'] || !raw['hooks/hooks.json']) throw new Error('BOX_INTERACTIVE_MOD_MISSING')
  const files: Record<string, string> = {}
  for (const [rel, data] of Object.entries(raw)) files[rel] = data.toString('base64')
  return { files, sha256: boxBridgeModDigest(raw) }
}

async function walk(dir: string, root: string, out: Record<string, Buffer>): Promise<void> {
  for (const name of await readdir(dir)) {
    const path = join(dir, name)
    const rel = relative(root, path).split(sep).join('/')
    if (skipBoxBridgeFile(rel, name)) continue
    if ((await stat(path)).isDirectory()) await walk(path, root, out)
    else out[rel] = await readFile(path)
  }
}

export async function readBoxBridgeMod(root: string = boxBridgeModRoot()): Promise<BoxBridgeMod> {
  const raw: Record<string, Buffer> = {}
  const bundle = join(root, 'oc-bridge')
  await walk(bundle, bundle, raw)
  const assets = boxBridgeAssets(raw)
  return { ...assets, hostPy: await readFile(join(root, 'host.py'), 'utf8') }
}
