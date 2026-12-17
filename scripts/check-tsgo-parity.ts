#!/usr/bin/env tsx
/**
 * Offline `tsc` vs `tsgo` (`@typescript/native-preview`) parity & benchmark harness (OCP-08).
 *
 * Detects whether `tsgo` is installed; when installed, runs `tsc --noEmit` vs `tsgo --noEmit`
 * on the target tsconfig and diffs normalized `(file, line, col, code)` diagnostics.
 * When `tsgo` is absent, reports `status: "tsgo_not_installed"` cleanly and exits `0`
 * (or exits `2` if `--require-tsgo` is passed).
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export interface TsgoParityOptions {
  cwd: string
  project: string
  tsgoBin: string
  tscBin: string
  json: boolean
  requireTsgo: boolean
  help: boolean
}

export interface NormalizedDiagnostic {
  file: string
  line: number
  col: number
  severity: string
  code: string
  message: string
}

export interface TsgoParityReport {
  status: 'tsgo_not_installed' | 'parity_match' | 'parity_mismatch' | 'error'
  tsgoInstalled: boolean
  tsgoBin: string | null
  tsgoVersion: string | null
  tscBin: string | null
  tscVersion: string | null
  project: string
  tscMs: number | null
  tsgoMs: number | null
  speedup: number | null
  tscExitCode: number | null
  tsgoExitCode: number | null
  tscDiagnosticCount: number
  tsgoDiagnosticCount: number
  matchedCount: number
  onlyInTsc: NormalizedDiagnostic[]
  onlyInTsgo: NormalizedDiagnostic[]
  message: string
}

export function parseTsgoParityArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): TsgoParityOptions {
  const opts: TsgoParityOptions = {
    cwd: REPO_ROOT,
    project: 'tsconfig.json',
    tsgoBin: env.TSGO_BIN?.trim() || 'tsgo',
    tscBin: env.TSC_BIN?.trim() || 'tsc',
    json: false,
    requireTsgo: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--json') opts.json = true
    else if (a === '--require-tsgo') opts.requireTsgo = true
    else if (a === '--help' || a === '-h') opts.help = true
    else if (a === '--project' || a === '-p') {
      const v = argv[++i]?.trim()
      if (!v) throw new Error(`${a} requires a path`)
      opts.project = v
    } else if (a === '--tsgo-bin') {
      const v = argv[++i]?.trim()
      if (!v) throw new Error('--tsgo-bin requires a path')
      opts.tsgoBin = v
    } else if (a === '--tsc-bin') {
      const v = argv[++i]?.trim()
      if (!v) throw new Error('--tsc-bin requires a path')
      opts.tscBin = v
    } else if (a === '--cwd') {
      const v = argv[++i]?.trim()
      if (!v) throw new Error('--cwd requires a path')
      opts.cwd = path.resolve(v)
    } else {
      throw new Error(`unknown argument: ${a}`)
    }
  }
  return opts
}

function probeExecutable(
  binPath: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { ok: boolean; version: string | null } {
  const res = spawnSync(binPath, ['--version'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (res.status !== 0) return { ok: false, version: null }
  const ver = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0]?.trim() || null
  return { ok: true, version: ver }
}

export function detectCompilerBin(
  binOrName: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): { found: boolean; binPath: string | null; version: string | null } {
  if (binOrName.includes('/') || binOrName.includes('\\') || binOrName.startsWith('.')) {
    const abs = path.isAbsolute(binOrName) ? binOrName : path.resolve(cwd, binOrName)
    if (!existsSync(abs)) return { found: false, binPath: null, version: null }
    const probed = probeExecutable(abs, cwd, env)
    return probed.ok
      ? { found: true, binPath: abs, version: probed.version }
      : { found: false, binPath: null, version: null }
  }

  const candidates = [
    path.join(cwd, 'node_modules', '.bin', binOrName),
    path.join(REPO_ROOT, 'node_modules', '.bin', binOrName),
  ]
  for (const cand of candidates) {
    if (!existsSync(cand)) continue
    const probed = probeExecutable(cand, cwd, env)
    if (probed.ok) return { found: true, binPath: cand, version: probed.version }
  }

  const onPath = probeExecutable(binOrName, cwd, env)
  return onPath.ok
    ? { found: true, binPath: binOrName, version: onPath.version }
    : { found: false, binPath: null, version: null }
}

const DIAG_PAREN_RE = /^(.+?)\((\d+),(\d+)\):\s+(error|warning|message)\s+(TS\d+):\s+(.*)$/
const DIAG_COLON_RE = /^(.+?):(\d+):(\d+)\s+-\s+(error|warning|message)\s+(TS\d+):\s+(.*)$/

export function parseTscDiagnostics(output: string, cwd: string): NormalizedDiagnostic[] {
  const diags: NormalizedDiagnostic[] = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    const m = DIAG_PAREN_RE.exec(line) ?? DIAG_COLON_RE.exec(line)
    if (!m) continue
    const normFile = path.relative(cwd, path.resolve(cwd, m[1]!)).replace(/\\/g, '/')
    diags.push({
      file: normFile,
      line: Number.parseInt(m[2]!, 10),
      col: Number.parseInt(m[3]!, 10),
      severity: m[4]!,
      code: m[5]!,
      message: m[6]!,
    })
  }
  return diags
}

function diagKey(d: NormalizedDiagnostic): string {
  return `${d.file}:${d.line}:${d.col}:${d.code}`
}

function compareDiag(a: NormalizedDiagnostic, b: NormalizedDiagnostic): number {
  return (
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.col - b.col ||
    a.code.localeCompare(b.code)
  )
}

export function diffDiagnostics(
  tscDiags: readonly NormalizedDiagnostic[],
  tsgoDiags: readonly NormalizedDiagnostic[],
): {
  matchedCount: number
  onlyInTsc: NormalizedDiagnostic[]
  onlyInTsgo: NormalizedDiagnostic[]
} {
  const tsgoBuckets = new Map<string, NormalizedDiagnostic[]>()
  for (const d of tsgoDiags) {
    const k = diagKey(d)
    const list = tsgoBuckets.get(k)
    if (list) list.push(d)
    else tsgoBuckets.set(k, [d])
  }

  let matchedCount = 0
  const onlyInTsc: NormalizedDiagnostic[] = []
  for (const d of tscDiags) {
    const list = tsgoBuckets.get(diagKey(d))
    if (list && list.length > 0) {
      list.shift()
      matchedCount++
    } else {
      onlyInTsc.push(d)
    }
  }

  const onlyInTsgo: NormalizedDiagnostic[] = []
  for (const remaining of tsgoBuckets.values()) {
    onlyInTsgo.push(...remaining)
  }

  onlyInTsc.sort(compareDiag)
  onlyInTsgo.sort(compareDiag)
  return { matchedCount, onlyInTsc, onlyInTsgo }
}

function runTypecheck(
  binPath: string,
  projectPath: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { exitCode: number; ms: number; output: string } {
  const t0 = Date.now()
  const res = spawnSync(binPath, ['--noEmit', '--pretty', 'false', '-p', projectPath], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const ms = Date.now() - t0
  const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
  return { exitCode: res.status ?? 1, ms, output }
}

export function runTsgoParityCheck(
  opts: TsgoParityOptions,
  env: NodeJS.ProcessEnv = process.env,
): { exitCode: number; report: TsgoParityReport } {
  const tsgoProbe = detectCompilerBin(opts.tsgoBin, opts.cwd, env)
  if (!tsgoProbe.found || !tsgoProbe.binPath) {
    const report: TsgoParityReport = {
      status: 'tsgo_not_installed',
      tsgoInstalled: false,
      tsgoBin: null,
      tsgoVersion: null,
      tscBin: null,
      tscVersion: null,
      project: opts.project,
      tscMs: null,
      tsgoMs: null,
      speedup: null,
      tscExitCode: null,
      tsgoExitCode: null,
      tscDiagnosticCount: 0,
      tsgoDiagnosticCount: 0,
      matchedCount: 0,
      onlyInTsc: [],
      onlyInTsgo: [],
      message: `tsgo binary "${opts.tsgoBin}" is not installed`,
    }
    return { exitCode: opts.requireTsgo ? 2 : 0, report }
  }

  const tscProbe = detectCompilerBin(opts.tscBin, opts.cwd, env)
  const projectAbs = path.resolve(opts.cwd, opts.project)
  if (!tscProbe.found || !tscProbe.binPath || !existsSync(projectAbs)) {
    const msg = !existsSync(projectAbs)
      ? `tsconfig project not found: ${opts.project}`
      : `tsc binary "${opts.tscBin}" not found`
    return {
      exitCode: 2,
      report: {
        status: 'error',
        tsgoInstalled: true,
        tsgoBin: tsgoProbe.binPath,
        tsgoVersion: tsgoProbe.version,
        tscBin: tscProbe.binPath,
        tscVersion: tscProbe.version,
        project: opts.project,
        tscMs: null,
        tsgoMs: null,
        speedup: null,
        tscExitCode: null,
        tsgoExitCode: null,
        tscDiagnosticCount: 0,
        tsgoDiagnosticCount: 0,
        matchedCount: 0,
        onlyInTsc: [],
        onlyInTsgo: [],
        message: msg,
      },
    }
  }

  const tscRun = runTypecheck(tscProbe.binPath, projectAbs, opts.cwd, env)
  const tsgoRun = runTypecheck(tsgoProbe.binPath, projectAbs, opts.cwd, env)
  const tscDiags = parseTscDiagnostics(tscRun.output, opts.cwd)
  const tsgoDiags = parseTscDiagnostics(tsgoRun.output, opts.cwd)
  const diff = diffDiagnostics(tscDiags, tsgoDiags)
  const parityOk =
    diff.onlyInTsc.length === 0 &&
    diff.onlyInTsgo.length === 0 &&
    tscRun.exitCode === tsgoRun.exitCode
  const speedup = tsgoRun.ms > 0 ? Number((tscRun.ms / tsgoRun.ms).toFixed(2)) : null

  const report: TsgoParityReport = {
    status: parityOk ? 'parity_match' : 'parity_mismatch',
    tsgoInstalled: true,
    tsgoBin: tsgoProbe.binPath,
    tsgoVersion: tsgoProbe.version,
    tscBin: tscProbe.binPath,
    tscVersion: tscProbe.version,
    project: opts.project,
    tscMs: tscRun.ms,
    tsgoMs: tsgoRun.ms,
    speedup,
    tscExitCode: tscRun.exitCode,
    tsgoExitCode: tsgoRun.exitCode,
    tscDiagnosticCount: tscDiags.length,
    tsgoDiagnosticCount: tsgoDiags.length,
    matchedCount: diff.matchedCount,
    onlyInTsc: diff.onlyInTsc,
    onlyInTsgo: diff.onlyInTsgo,
    message: parityOk
      ? `tsc (${tscRun.ms}ms) and tsgo (${tsgoRun.ms}ms) matched (${diff.matchedCount} diagnostics)`
      : `parity mismatch: onlyInTsc=${diff.onlyInTsc.length}, onlyInTsgo=${diff.onlyInTsgo.length}, tscExit=${tscRun.exitCode}, tsgoExit=${tsgoRun.exitCode}`,
  }
  return { exitCode: parityOk ? 0 : 1, report }
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  let opts: TsgoParityOptions
  try {
    opts = parseTsgoParityArgs(argv)
  } catch (err) {
    console.error(`[tsgo-parity] ${(err as Error).message}`)
    return 2
  }
  if (opts.help) {
    console.log(
      'Usage: tsx scripts/check-tsgo-parity.ts [--json] [--project <tsconfig>] [--tsgo-bin <path>] [--tsc-bin <path>] [--cwd <dir>] [--require-tsgo]',
    )
    return 0
  }

  const { exitCode, report } = runTsgoParityCheck(opts)
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`[tsgo-parity] status=${report.status} — ${report.message}`)
    for (const d of report.onlyInTsc) {
      console.error(`  only-in-tsc : ${d.file}(${d.line},${d.col}) ${d.code}: ${d.message}`)
    }
    for (const d of report.onlyInTsgo) {
      console.error(`  only-in-tsgo: ${d.file}(${d.line},${d.col}) ${d.code}: ${d.message}`)
    }
  }
  return exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)))
}
