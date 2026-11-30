#!/usr/bin/env tsx
// run-governance-fast.ts — Pure 14-gate concurrent executor for `npm run check:governance:fast`
// (includes `tsx scripts/check-context-static.ts --skip-sub-evals`; OCV5-947).
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export type ScheduledTask = { id: string; script: string; args: readonly string[] }
export interface GovernanceFastOptions {
  cwd: string
  concurrency: number
  keepGoing: boolean
  help?: boolean
}

const RAW_GATES: readonly [string, string, (readonly string[])?][] = [
  ['docs-links', 'scripts/check-docs-links.ts'],
  ['ui-gates', 'scripts/check-ui-hard-gates.ts'],
  ['no-weak-downgrade', 'scripts/check-no-silent-model-downgrade.ts'],
  ['route-sync', 'scripts/check-v5-route-sync.ts'],
  ['changelog-guard', 'scripts/check-changelog-guard.ts'],
  ['feature-flags-ttl', 'scripts/check-feature-flags-ttl.ts', ['--fail-on-expired']],
  ['rest-contract', 'scripts/check-rest-contract-compat.ts'],
  ['scheduler-wiring', 'scripts/check-schedulers.ts'],
  ['agent-containers-sql', 'packages/commercial/scripts/lint-agent-containers-sql.ts'],
  ['test-retries', 'scripts/check-v5-test-retries.ts'],
  ['integ-tiers', 'scripts/check-integ-tiers.ts'],
  ['e2e-selectors', 'scripts/check-v5-e2e-selectors.ts'],
  ['debt-ttl', 'scripts/check-debt-ttl.ts', ['--enforce']],
  ['context-static', 'scripts/check-context-static.ts', ['--skip-sub-evals']],
]

export const CORE_GOVERNANCE_GATES: readonly ScheduledTask[] = RAW_GATES.map(
  ([id, script, args = []]) => ({ id, script, args }),
)

export function parseGovernanceFastArgs(argv: readonly string[], env = process.env) {
  const cpuCap = Math.max(2, Math.min(os.availableParallelism?.() ?? 4, 8))
  const concurrency = Number.parseInt(env.OC_GOV_FAST_CONCURRENCY ?? '', 10) || cpuCap
  const opts: GovernanceFastOptions = { cwd: REPO_ROOT, concurrency, keepGoing: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--cwd') {
      const v = argv[++i]
      if (!v?.trim()) throw new Error('--cwd requires a value')
      opts.cwd = path.resolve(v)
    } else if (a === '--concurrency') {
      const n = Number.parseInt(argv[++i] ?? '', 10)
      if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid --concurrency: ${argv[i]}`)
      opts.concurrency = n
    } else if (a === '--keep-going') opts.keepGoing = true
    else if (a === '--help' || a === '-h') opts.help = true
    else throw new Error(`unknown argument: ${a}`)
  }
  return opts
}

const GIT_ENV_STRIP = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'])

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_ENV_STRIP.has(k)))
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

export async function runTasksParallel(tasks: readonly ScheduledTask[], o: GovernanceFastOptions) {
  const realCwd = realpathSync(o.cwd)
  const gateEnv = childGateEnv(realCwd)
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
      const cArgs = [...(tsx ? [tsx] : []), path.join(realCwd, task.script), ...task.args]
      const child = spawn(tsx ? process.execPath : 'tsx', cArgs, {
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
    console.log('Usage: tsx scripts/run-governance-fast.ts [--concurrency <n>] [--keep-going]')
    return 0
  }
  let realRoot: string
  let res: { ok: boolean; failedIds: string[] }
  const t0 = Date.now()
  try {
    realRoot = validateGovernanceRepo(opts.cwd)
    res = await runTasksParallel(CORE_GOVERNANCE_GATES, { ...opts, cwd: realRoot })
  } catch (err) {
    console.error(`[governance:fast] ERROR: ${(err as Error).message}`)
    return 1
  }
  const ms = Date.now() - t0
  if (!res.ok) console.error(`[governance:fast] FAILED (${res.failedIds.join(', ')}) in ${ms}ms`)
  else console.log(`[governance:fast] all ${CORE_GOVERNANCE_GATES.length} gates passed in ${ms}ms`)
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
