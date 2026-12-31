#!/usr/bin/env tsx
// run-governance-fast.ts — Lean safety-first concurrent executor for `npm run check:governance:fast`
// (OCV5-955 2026-12-01 P0 selfhost de-armoring: default runs core safety gates only;
// pass `--legacy-all` to opt into the full legacy governance/ratchet suite).
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export type ScheduledTask = {
  id: string
  script: string
  args: readonly string[]
  needsBase?: boolean
}
export type GovernanceRunner = 'auto' | 'bun' | 'tsx'

export interface GovernanceFastOptions {
  cwd: string
  concurrency: number
  keepGoing: boolean
  legacyAll?: boolean
  base?: string
  runner?: GovernanceRunner
  help?: boolean
}

type RawGateSpec = readonly [string, string, (readonly string[])?, boolean?]

// Default lean safety-first mechanical gates (OCV5-1194: ZERO LLM audit gates in default fast gate):
//   - Hard safety bottom lines: secrets/SAST (`check-security-sast`) + destructive DDL (`check-pg-migration-safety`)
//   - Zero-false-positive lightweight structural guards (SQL lint, scheduler wiring, silent model downgrade, context static, incremental hygiene, config registry)
const RAW_CORE_GATES: readonly RawGateSpec[] = [
  ['security-sast', 'scripts/check-security-sast.ts', ['--enforce']],
  ['pg-migration-safety', 'scripts/check-pg-migration-safety.ts', ['--no-squawk'], true],
  ['agent-containers-sql', 'packages/commercial/scripts/lint-agent-containers-sql.ts'],
  ['scheduler-wiring', 'scripts/check-schedulers.ts'],
  ['no-weak-downgrade', 'scripts/check-no-silent-model-downgrade.ts'],
  ['context-static', 'scripts/check-context-static.ts', ['--skip-sub-evals']],
  ['incremental-hygiene', 'scripts/check-incremental-hygiene.ts', [], true],
  ['config-registry', 'scripts/check-config-registry.ts', ['--enforce']],
  ['hard-limits', 'scripts/check-hard-limits.ts', ['--enforce'], true],
  ['ocp-protocol', 'scripts/check-ocp-protocol.ts', ['--strict']],
  ['route-sync', 'scripts/check-v5-route-sync.ts'],
  ['pool-behavior', 'scripts/check-pool-behavior.ts'],
  ['system-capability-parity', 'scripts/check-system-capability-parity.ts'],
]

// Legacy heavy/advisory governance gates (excluded from default fast gate; opt-in via `--legacy-all`).
const RAW_LEGACY_GATES: readonly RawGateSpec[] = [
  ['ddl-audit-premerge', 'scripts/check-ddl-audit-premerge.ts', [], true],
  ['docs-links', 'scripts/check-docs-links.ts'],
  ['ui-gates', 'scripts/check-ui-hard-gates.ts'],
  ['changelog-guard', 'scripts/check-changelog-guard.ts'],
  ['feature-flags-ttl', 'scripts/check-feature-flags-ttl.ts', ['--fail-on-expired']],
  ['rest-contract', 'scripts/check-rest-contract-compat.ts'],
  ['test-retries', 'scripts/check-v5-test-retries.ts'],
  ['integ-tiers', 'scripts/check-integ-tiers.ts'],
  ['e2e-selectors', 'scripts/check-v5-e2e-selectors.ts'],
  ['debt-ttl', 'scripts/check-debt-ttl.ts', ['--enforce']],
  ['monotonic-baselines', 'scripts/check-monotonic-baselines.ts', [], true],
  ['file-size-ratchet', 'scripts/check-file-size-ratchet.ts', [], true],
  ['ai-smells-ratchet', 'scripts/check-ai-smells-ratchet.ts', ['--enforce'], true],
  ['complexity-ratchet', 'scripts/check-complexity-ratchet.ts', ['--enforce'], true],
  ['clones-ratchet', 'scripts/check-clones-ratchet.ts', ['--enforce', '--changed-only'], true],
  ['incident-regressions', 'scripts/check-v5-incident-regressions.ts'],
  ['fix-trailers', 'scripts/check-v5-fix-trailers.sh', ['--repo', '.']],
  ['a0-monotonic', 'scripts/check-a0-monotonic.ts', [], true],
  ['cross-family-audit', 'scripts/check-cross-family-audit.ts', ['--enforce-commit'], true],
]

const toTask = ([id, script, args = [], needsBase = false]: RawGateSpec): ScheduledTask =>
  needsBase ? { id, script, args, needsBase: true } : { id, script, args }

export const CORE_GOVERNANCE_GATES: readonly ScheduledTask[] = RAW_CORE_GATES.map(toTask)
export const LEGACY_GOVERNANCE_GATES: readonly ScheduledTask[] = RAW_LEGACY_GATES.map(toTask)
export const ALL_LEGACY_GOVERNANCE_GATES: readonly ScheduledTask[] = [
  ...CORE_GOVERNANCE_GATES,
  ...LEGACY_GOVERNANCE_GATES,
]

export function selectGovernanceGates(opts: Pick<GovernanceFastOptions, 'legacyAll'>): readonly ScheduledTask[] {
  return opts.legacyAll ? ALL_LEGACY_GOVERNANCE_GATES : CORE_GOVERNANCE_GATES
}

export function parseGovernanceFastArgs(argv: readonly string[], env = process.env) {
  const cpuCap = Math.max(2, Math.min(os.availableParallelism?.() ?? 4, 10))
  const concurrency = Number.parseInt(env.OC_GOV_FAST_CONCURRENCY ?? '', 10) || cpuCap
  const rawEnvRunner = env.OC_GOV_RUNNER?.trim()
  let runner: GovernanceRunner = 'auto'
  if (rawEnvRunner) {
    if (rawEnvRunner !== 'auto' && rawEnvRunner !== 'bun' && rawEnvRunner !== 'tsx') {
      throw new Error(`invalid OC_GOV_RUNNER: ${rawEnvRunner}`)
    }
    runner = rawEnvRunner
  }
  const opts: GovernanceFastOptions = {
    cwd: REPO_ROOT,
    concurrency,
    keepGoing: false,
    legacyAll: false,
    runner,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--cwd') {
      const v = argv[++i]
      if (!v?.trim()) throw new Error('--cwd requires a value')
      opts.cwd = path.resolve(v)
    } else if (a === '--base') {
      const v = argv[++i]
      if (!v?.trim()) throw new Error('--base requires a value')
      opts.base = v.trim()
    } else if (a === '--concurrency') {
      const n = Number.parseInt(argv[++i] ?? '', 10)
      if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid --concurrency: ${argv[i]}`)
      opts.concurrency = n
    } else if (a === '--runner') {
      const v = argv[++i]?.trim()
      if (v !== 'auto' && v !== 'bun' && v !== 'tsx') {
        throw new Error(`invalid --runner: ${argv[i] ?? ''}`)
      }
      opts.runner = v
    } else if (a === '--keep-going') opts.keepGoing = true
    else if (a === '--legacy-all') opts.legacyAll = true
    else if (a === '--help' || a === '-h') opts.help = true
    else throw new Error(`unknown argument: ${a}`)
  }
  return opts
}

const GIT_ENV_STRIP = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'])

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_ENV_STRIP.has(k)))
}

export function resolveDefaultBaseRef(realCwd: string, explicitBase?: string): string {
  if (explicitBase) return explicitBase
  const env = sanitizedGitEnv()
  const runGit = (args: string[]) =>
    spawnSync('git', ['-C', realCwd, '-c', 'safe.directory=*', ...args], { encoding: 'utf8', env })
  const headRes = runGit(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  const headSha = headRes.status === 0 ? headRes.stdout.trim() : ''
  const statusRes = runGit(['--no-optional-locks', 'status', '--porcelain'])
  const isWorktreeClean = statusRes.status === 0 && statusRes.stdout.trim() === ''

  const envCandidates = [env.OC_V5_GOVERNANCE_BASE_REF?.trim(), env.GITHUB_EVENT_BEFORE?.trim()].filter(
    (v): v is string => !!v && !/^0+$/.test(v),
  )
  for (const candidate of [...envCandidates, 'origin/feat/v5-aurora-rewrite', 'HEAD~1', 'HEAD']) {
    const r = runGit(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`])
    if (r.status !== 0) continue
    if (
      (candidate === 'origin/feat/v5-aurora-rewrite' || envCandidates.includes(candidate)) &&
      isWorktreeClean &&
      headSha
    ) {
      const mb = runGit(['merge-base', candidate, 'HEAD'])
      if (mb.status === 0 && mb.stdout.trim() === headSha) continue
    }
    return candidate
  }
  return 'HEAD'
}

export function validateGovernanceRepo(cwd: string, gates = CORE_GOVERNANCE_GATES): string {
  const realCwd = realpathSync(cwd)
  if (!existsSync(path.join(realCwd, 'package.json')))
    throw new Error(`missing package.json: ${cwd}`)
  const gArgs = ['-C', realCwd, '-c', 'safe.directory=*', 'rev-parse', '--show-toplevel']
  const top = spawnSync('git', gArgs, { encoding: 'utf8', env: sanitizedGitEnv() })
  const topDir = top.status === 0 ? top.stdout.trim() : ''
  if (!topDir || realpathSync(topDir) !== realCwd) throw new Error(`not repo root: ${cwd}`)
  const missing = gates.map((g) => g.script).filter((rel) => !existsSync(path.join(realCwd, rel)))
  if (missing.length) throw new Error(`missing gate scripts: ${missing.join(', ')}`)
  return realCwd
}

function isPathInside(candidate: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function resolveMaybeReal(p: string): string {
  if (existsSync(p)) return realpathSync(p)
  const dir = path.dirname(p)
  return existsSync(dir) ? path.join(realpathSync(dir), path.basename(p)) : path.resolve(p)
}

function childGateEnv(realCwd: string): NodeJS.ProcessEnv {
  const callerCwd = process.cwd()
  const env = sanitizedGitEnv()
  const rawIdx = process.env.GIT_INDEX_FILE
  if (!rawIdx) return env
  const absIdx = resolveMaybeReal(path.resolve(callerCwd, rawIdx))
  const r = spawnSync(
    'git',
    ['-C', realCwd, '-c', 'safe.directory=*', 'rev-parse', '--path-format=absolute', '--git-dir'],
    { encoding: 'utf8', env },
  )
  const tGit = r.status === 0 ? r.stdout.trim() : ''
  const realGitDir = tGit ? realpathSync(tGit) : ''
  const otherWorktreesDir = realGitDir ? path.join(realGitDir, 'worktrees') : ''
  if (realGitDir && isPathInside(absIdx, realGitDir) && !isPathInside(absIdx, otherWorktreesDir)) {
    env.GIT_INDEX_FILE = absIdx
    return env
  }
  throw new Error(`GIT_INDEX_FILE does not belong to target worktree: ${rawIdx}`)
}

const TSX_ONLY_GATES: ReadonlySet<string> = new Set([])

export function probeBunAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  const res = spawnSync('bun', ['--version'], { env, stdio: 'ignore', timeout: 3000 })
  return res.status === 0
}

export function resolveGovernanceRunner(
  requested: GovernanceRunner = 'auto',
  env: NodeJS.ProcessEnv = process.env,
): 'bun' | 'tsx' {
  if (requested === 'tsx') return 'tsx'
  if (requested === 'bun') {
    if (!probeBunAvailable(env)) {
      throw new Error('bun runner requested, but `bun` is not available in PATH')
    }
    return 'bun'
  }
  return probeBunAvailable(env) ? 'bun' : 'tsx'
}

export async function runTasksParallel(tasks: readonly ScheduledTask[], o: GovernanceFastOptions) {
  const realCwd = realpathSync(o.cwd)
  const gateEnv = childGateEnv(realCwd)
  const resolvedRunner = resolveGovernanceRunner(o.runner ?? 'auto', gateEnv)
  const cliRel = 'node_modules/tsx/dist/cli.mjs'
  const tsx = [realCwd, REPO_ROOT].map((r) => path.join(r, cliRel)).find(existsSync)
  const active = new Set<ChildProcess>()
  const failedIds: string[] = []
  let cursor = 0
  let aborted = false
  const worker = async () => {
    while (!aborted && cursor < tasks.length) {
      const task = tasks[cursor++]!
      const t0 = Date.now()
      const isShell = task.script.endsWith('.sh')
      const useBun = !isShell && resolvedRunner === 'bun' && !TSX_ONLY_GATES.has(task.id)
      const cmd = isShell ? 'bash' : useBun ? 'bun' : tsx ? process.execPath : 'tsx'
      const cArgs = isShell
        ? [path.join(realCwd, task.script), ...task.args]
        : useBun
          ? [path.join(realCwd, task.script), ...task.args]
          : [...(tsx ? [tsx] : []), path.join(realCwd, task.script), ...task.args]
      const child = spawn(cmd, cArgs, {
        cwd: realCwd,
        env: gateEnv,
        stdio: 'pipe',
      })
      child.stdin?.end()
      active.add(child)
      const out: Buffer[] = []
      child.stdout?.on('data', (b: Buffer) => out.push(b))
      child.stderr?.on('data', (b: Buffer) => out.push(b))
      const code = await new Promise<number>((res) => {
        child.on('close', (c, sig) => res(sig ? 1 : (c ?? 1)))
        child.on('error', (e) => {
          out.push(Buffer.from(e.message))
          res(1)
        })
      })
      active.delete(child)
      const ms = Date.now() - t0
      if (code === 0) console.log(`  ✓ [${task.id}] (${ms}ms)`)
      else if (!aborted || o.keepGoing) {
        failedIds.push(task.id)
        const msg = Buffer.concat(out).toString('utf8').trim()
        if (msg) process.stderr.write(`${msg}\n`)
        console.error(`  ✗ [${task.id}] failed (exit=${code}, ${ms}ms)`)
        if (!o.keepGoing) {
          aborted = true
          for (const c of active) {
            if (c.exitCode === null && !c.killed) c.kill('SIGTERM')
            setTimeout(() => c.exitCode === null && c.kill('SIGKILL'), 2000).unref()
          }
        }
      }
    }
  }
  const slots = Math.min(Math.max(1, o.concurrency), Math.max(1, tasks.length))
  await Promise.all(Array.from({ length: slots }, () => worker()))
  return { ok: failedIds.length === 0, failedIds }
}

export async function runGovernanceFast(opts: GovernanceFastOptions): Promise<number> {
  if (opts.help) {
    console.log(
      'Usage: tsx scripts/run-governance-fast.ts [--concurrency <n>] [--keep-going] [--base <ref>] [--runner <auto|bun|tsx>] [--legacy-all]',
    )
    return 0
  }
  const selectedGates = selectGovernanceGates(opts)
  let realRoot: string
  let res: { ok: boolean; failedIds: string[] }
  const t0 = Date.now()
  try {
    realRoot = validateGovernanceRepo(opts.cwd, selectedGates)
    const baseRef = selectedGates.some((g) => g.needsBase)
      ? resolveDefaultBaseRef(realRoot, opts.base)
      : undefined
    const resolvedTasks = selectedGates.map((g) => {
      if (!g.needsBase || g.args.includes('--base')) return g
      if (g.id === 'ddl-audit-premerge') {
        return opts.base ? { ...g, args: [...g.args, '--base', opts.base] } : g
      }
      return baseRef ? { ...g, args: [...g.args, '--base', baseRef] } : g
    })
    res = await runTasksParallel(resolvedTasks, { ...opts, cwd: realRoot })
  } catch (err) {
    console.error(`[governance:fast] ERROR: ${(err as Error).message}`)
    return 1
  }
  const ms = Date.now() - t0
  const modeLabel = opts.legacyAll ? 'legacy-all' : 'core'
  if (!res.ok)
    console.error(`[governance:fast] FAILED (${modeLabel}: ${res.failedIds.join(', ')}) in ${ms}ms`)
  else
    console.log(
      `[governance:fast] all ${selectedGates.length} ${modeLabel} gates passed in ${ms}ms`,
    )
  return res.ok ? 0 : 1
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false
  const entryPath = existsSync(process.argv[1])
    ? realpathSync(process.argv[1])
    : path.resolve(process.argv[1])
  return import.meta.url === pathToFileURL(entryPath).href
}

if (isDirectEntry()) {
  try {
    runGovernanceFast(parseGovernanceFastArgs(process.argv.slice(2))).then((c) => process.exit(c))
  } catch (err) {
    console.error(`[governance:fast] ${(err as Error).message}`)
    process.exit(2)
  }
}
