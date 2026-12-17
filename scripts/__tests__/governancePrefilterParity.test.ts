import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import esbuild from 'esbuild'
import {
  BASELINE_REL_PATH as CONFIG_BASELINE_REL_PATH,
  countDirectProcessEnvInFile,
  discoverProductionFiles as discoverConfigFiles,
  extractSpecsFromRoot,
  scanFileConfigRegistry,
  scanFileConfigRegistryWithDirectEnv,
} from '../check-config-registry.ts'
import {
  BASELINE_REL_PATH as SAST_BASELINE_REL_PATH,
  discoverProductionFiles as discoverSastFiles,
  scanAstSecurityAntipatterns,
  scanFileSecurity,
  scanSecretsInText,
} from '../check-security-sast.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SAST_SCRIPT_PATH = path.resolve(REPO_ROOT, 'scripts/check-security-sast.ts')
const CONFIG_SCRIPT_PATH = path.resolve(REPO_ROOT, 'scripts/check-config-registry.ts')

function loadBaselineFileSet(relPath: string): Set<string> {
  const raw = JSON.parse(readFileSync(path.join(REPO_ROOT, relPath), 'utf8')) as {
    entries: Record<string, number>
  }
  return new Set(Object.keys(raw.entries).map((k) => k.split('|')[0]!))
}

function selectParityFiles(
  allFiles: readonly string[],
  priorityFiles: ReadonlySet<string>,
  cleanStride: number,
  fullMode: boolean,
): string[] {
  const sorted = [...allFiles].sort()
  if (fullMode) return sorted
  const selected: string[] = []
  let cleanIdx = 0
  for (const rel of sorted) {
    if (priorityFiles.has(rel)) {
      selected.push(rel)
    } else {
      if (cleanIdx % cleanStride === 0) selected.push(rel)
      cleanIdx++
    }
  }
  return selected
}

function bundleScriptCjs(entryPath: string): string {
  const out = esbuild.buildSync({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(entryPath).href) },
  })
  return out.outputFiles[0]!.text.replace(/^#![^\n]*\n/, '')
}

interface ParityMismatch {
  gate: 'sast' | 'config'
  file: string
  fastJson: string
  fullJson: string
}

async function runParallelParity(opts: {
  sastFiles: readonly string[]
  configFiles: readonly string[]
  workerCtx: { knownEnvKeys: Set<string>; hotkeyEnvKeys: Set<string> }
  workers: number
}): Promise<ParityMismatch[]> {
  const sastCode = bundleScriptCjs(SAST_SCRIPT_PATH)
  const configCode = bundleScriptCjs(CONFIG_SCRIPT_PATH)

  const sastBuckets: string[][] = Array.from({ length: opts.workers }, () => [])
  const configBuckets: string[][] = Array.from({ length: opts.workers }, () => [])
  for (let i = 0; i < opts.sastFiles.length; i++) {
    sastBuckets[i % opts.workers]!.push(opts.sastFiles[i]!)
  }
  for (let i = 0; i < opts.configFiles.length; i++) {
    configBuckets[i % opts.workers]!.push(opts.configFiles[i]!)
  }

  const workerBootstrap = `
const { parentPort, workerData } = require('node:worker_threads');
const { createRequire } = require('node:module');
const { readFileSync } = require('node:fs');
const path = require('node:path');
function loadMod(code, scriptPath) {
  const m = { exports: {} };
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    m.exports, createRequire(scriptPath), m, scriptPath, path.dirname(scriptPath)
  );
  return m.exports;
}
const sast = loadMod(workerData.sastCode, workerData.sastPath);
const cfg = loadMod(workerData.configCode, workerData.configPath);
const mismatches = [];
for (const rel of workerData.sastFiles) {
  const text = readFileSync(path.join(workerData.root, rel), 'utf8');
  const fast = sast.scanFileSecurity(rel, text, { prefilter: true });
  const full = sast.scanFileSecurity(rel, text, { prefilter: false });
  const fastJson = JSON.stringify(fast);
  const fullJson = JSON.stringify(full);
  if (fastJson !== fullJson) {
    mismatches.push({ gate: 'sast', file: rel, fastJson, fullJson });
  }
}
for (const rel of workerData.configFiles) {
  const text = readFileSync(path.join(workerData.root, rel), 'utf8');
  const fast = cfg.scanFileConfigRegistryWithDirectEnv(rel, text, workerData.workerCtx, { prefilter: true });
  const full = cfg.scanFileConfigRegistryWithDirectEnv(rel, text, workerData.workerCtx, { prefilter: false });
  const fastJson = JSON.stringify(fast);
  const fullJson = JSON.stringify(full);
  if (fastJson !== fullJson) {
    mismatches.push({ gate: 'config', file: rel, fastJson, fullJson });
  }
}
parentPort.postMessage(mismatches);
`

  const perWorker = await Promise.all(
    Array.from({ length: opts.workers }, (_, idx) => {
      const sFiles = sastBuckets[idx]!
      const cFiles = configBuckets[idx]!
      if (sFiles.length === 0 && cFiles.length === 0) {
        return Promise.resolve([] as ParityMismatch[])
      }
      return new Promise<ParityMismatch[]>((resolve, reject) => {
        const w = new Worker(workerBootstrap, {
          eval: true,
          workerData: {
            root: REPO_ROOT,
            sastCode,
            sastPath: SAST_SCRIPT_PATH,
            configCode,
            configPath: CONFIG_SCRIPT_PATH,
            sastFiles: sFiles,
            configFiles: cFiles,
            workerCtx: opts.workerCtx,
          },
        })
        w.once('message', resolve)
        w.once('error', reject)
      })
    }),
  )
  return perWorker.flat()
}

describe('check-security-sast prefilter parity (synthetic boundary syntax)', () => {
  test('nested generics .query<...>, string parens, commented await fetch, SQL concat, aliased exec, and secrets', () => {
    const awsKey = `AKIA${'9Q2Z7M4X8K1L5P3R'}`
    const gcpKey = `AIza${'SyA9B8c7D6e5F4g3H2i1J0k9L8m7N6o5P4q'}`
    const ghPat = `ghp_${'a9B8c7D6e5F4g3H2i1J0k9L8m7N6o5P4q3R2s1'}`
    const oaiKey = `sk-proj-${'Z1x2C3v4B5n6M7a8S9d0F1g2H3j4K5l6Q7w8E9r0'}`
    const antKey = `sk-ant-api03-${'T9y8U7i6O5p4A3s2D1f0G9h8J7k6L5z4X3c2V1b0'}`
    const jwtTok = `eyJ${'hbGciOiJIUzI1NiJ9'}.eyJ${'zdWIiOiIxMjM0NTY3ODkwIn0'}.${'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'}`
    const pemHdr = `-----BEGIN ${'RSA PRIVATE'} KEY-----`
    const pemBody = 'MIIEpAIBAAKCAQEA3Tz2mr7SZiAMfQyuvBjM9OiZ1P5q8L2vK9wN4xR7tY6uI0oP'

    const cases: Array<{ name: string; file: string; code: string; expectedRules: string[] }> = [
      {
        name: 'nested generic .query<Record<string, Array<number>>> with unsafe SQL',
        file: 'packages/demo/src/nested-generic-unsafe.ts',
        code: `
export async function q(pool: { query: <T>(sql: string) => Promise<T> }, id: string) {
  return await pool.query<Record<string, Array<number>>>(\`SELECT * FROM users WHERE id = '\${id}'\`)
}
`,
        expectedRules: ['SEC-SAST-SQL-INTERPOLATION'],
      },
      {
        name: 'nested generic .query<Map<string, Set<string>>> safe parameterized',
        file: 'packages/demo/src/nested-generic-safe.ts',
        code: `
export async function q(pool: { query: <T>(sql: string, p: unknown[]) => Promise<T> }, id: string) {
  return await pool.query<Map<string, Set<string>>>('SELECT * FROM users WHERE id = $1', [id])
}
`,
        expectedRules: [],
      },
      {
        name: 'string literal containing unmatched parens/quotes before dynamic SQL concatenation',
        file: 'packages/demo/src/string-parens-unsafe.ts',
        code: `
export async function q(db: { query: (s: string) => Promise<void> }, x: string) {
  await db.query('SELECT ")" FROM items WHERE name = ' + x)
}
`,
        expectedRules: ['SEC-SAST-SQL-INTERPOLATION'],
      },
      {
        name: 'string literal with parens in safe parameterized query + second arg expression',
        file: 'packages/demo/src/string-parens-safe.ts',
        code: `
export async function q(db: { query: (s: string, args: unknown[]) => Promise<void> }, x: string) {
  await db.query('SELECT "()" FROM items WHERE name = $1', ['select ' + 'from ' + x])
}
`,
        expectedRules: [],
      },
      {
        name: 'commented await /* c */ fetch and await // c\\n globalThis.fetch inside loop',
        file: 'packages/demo/src/comment-await-fetch.ts',
        code: `
export async function crawl(urls: string[]) {
  for (const url of urls) {
    await /* inline comment */ fetch(url)
    await // line comment
      globalThis.fetch(url)
  }
}
`,
        expectedRules: ['SEC-SAST-UNBOUNDED-LOOP-AWAIT', 'SEC-SAST-UNBOUNDED-LOOP-AWAIT'],
      },
      {
        name: 'comment mentioning fetch after non-fetch await in loop (negative)',
        file: 'packages/demo/src/comment-fetch-negative.ts',
        code: `
export async function run(items: string[], work: (x: string) => Promise<void>) {
  for (const item of items) {
    await work(item) // fetch later outside loop
  }
}
`,
        expectedRules: [],
      },
      {
        name: 'SQL string concatenation with + across lines and unsafe template',
        file: 'packages/demo/src/sql-concat.ts',
        code: `
export async function del(conn: { execute: (s: string) => Promise<void> }, id: string) {
  await conn.execute('DELETE FROM sessions ' + 'WHERE id = ' + id)
}
`,
        expectedRules: ['SEC-SAST-SQL-INTERPOLATION'],
      },
      {
        name: 'aliased exec and namespace cp.execSync vs safe RegExp.exec',
        file: 'packages/demo/src/aliased-exec.ts',
        code: `
import { exec as runShell } from 'node:child_process'
import * as cp from 'child_process'

export function run(arg: string) {
  runShell(\`echo \${arg}\`)
  cp.execSync('ls ' + arg)
  const pat = /select/i
  return pat.exec(\`SELECT \${arg} FROM dual\`)
}
`,
        expectedRules: ['SEC-SAST-SHELL-INJECTION', 'SEC-SAST-SHELL-INJECTION'],
      },
      {
        name: 'secret scanner patterns + allowlist marker',
        file: 'packages/demo/src/secrets.ts',
        code: [
          `export const k1 = "${awsKey}"`,
          `export const k2 = "${gcpKey}"`,
          `export const k3 = "${ghPat}"`,
          `export const k4 = "${oaiKey}"`,
          `export const k5 = "${antKey}"`,
          `export const k6 = "${jwtTok}"`,
          `export const k7 = \`${pemHdr}\n${pemBody}\``,
          `export const jwtSigningKey = "super-secret-signing-value-99"`,
          `export const ok = "${ghPat}" // gitleaks:allow`,
        ].join('\n'),
        expectedRules: [
          'SEC-SECRET-AWS-ACCESS-KEY',
          'SEC-SECRET-GCP-API-KEY',
          'SEC-SECRET-GITHUB-PAT',
          'SEC-SECRET-OPENAI-KEY',
          'SEC-SECRET-ANTHROPIC-KEY',
          'SEC-SECRET-JWT-TOKEN',
          'SEC-SECRET-PRIVATE-KEY-PEM',
          'SEC-SECRET-JWT-SECRET',
        ],
      },
    ]

    for (const c of cases) {
      const fastAst = scanAstSecurityAntipatterns(c.file, c.code, { prefilter: true })
      const fullAst = scanAstSecurityAntipatterns(c.file, c.code, { prefilter: false })
      assert.deepEqual(fastAst, fullAst, `${c.name}: AST findings mismatch`)

      const fastSec = scanSecretsInText(c.file, c.code, { prefilter: true })
      const fullSec = scanSecretsInText(c.file, c.code, { prefilter: false })
      assert.deepEqual(fastSec, fullSec, `${c.name}: secret findings mismatch`)

      const fastAll = scanFileSecurity(c.file, c.code, { prefilter: true })
      const fullAll = scanFileSecurity(c.file, c.code, { prefilter: false })
      assert.deepEqual(fastAll, fullAll, `${c.name}: combined findings mismatch`)
      assert.deepEqual(
        fastAll.map((f) => f.ruleId),
        c.expectedRules,
        `${c.name}: unexpected ruleIds`,
      )
    }
  })
})

describe('check-config-registry prefilter parity (synthetic boundary syntax)', () => {
  test('NodeJS.ProcessEnv, args.env, env?.KEY, optional chaining, destructuring, and model literals', () => {
    const ctx = {
      knownEnvKeys: new Set(['KNOWN_L0_KEY', 'KNOWN_HOT_KEY', 'VITE_KNOWN_FLAG']),
      hotkeyEnvKeys: new Set(['KNOWN_HOT_KEY']),
    }

    const cases: Array<{ name: string; file: string; code: string; expectedRules: string[] }> = [
      {
        name: 'NodeJS.ProcessEnv custom parameter name',
        file: 'packages/commercial/src/node-process-env.ts',
        code: `
export function readCfg(cfg: NodeJS.ProcessEnv) {
  const a = cfg.UNREG_CUSTOM_PARAM
  const { UNREG_DESTRUCT_PARAM } = cfg
  return [a, cfg.KNOWN_L0_KEY, UNREG_DESTRUCT_PARAM]
}
`,
        expectedRules: ['CFG-UNREGISTERED-ENV', 'CFG-UNREGISTERED-ENV'],
      },
      {
        name: 'args.env and optional chaining env?.KEY / args?.env?.KEY',
        file: 'packages/commercial/src/args-and-optional-env.ts',
        code: `
export function readArgs(
  args: { env?: NodeJS.ProcessEnv },
  env: NodeJS.ProcessEnv | undefined,
  holder: { env: NodeJS.ProcessEnv },
) {
  return [
    args.env?.UNREG_ARGS_OPT,
    env?.UNREG_ENV_OPT,
    env?.['UNREG_ENV_BRACKET'],
    holder.env.UNREG_HOLDER_KEY,
    process.env?.UNREG_PROC_OPT,
    import.meta.env?.VITE_UNREG_OPT,
    env?.KNOWN_HOT_KEY,
  ]
}
`,
        expectedRules: [
          'CFG-UNREGISTERED-ENV',
          'CFG-UNREGISTERED-ENV',
          'CFG-UNREGISTERED-ENV',
          'CFG-UNREGISTERED-ENV',
          'CFG-UNREGISTERED-ENV',
          'CFG-UNREGISTERED-ENV',
        ],
      },
      {
        name: 'top-level frozen hotkey + destructuring process.env',
        file: 'packages/commercial/src/toplevel-hotkey.ts',
        code: `
const TOP = process.env.KNOWN_HOT_KEY
const { UNREG_TOP_KEY } = process.env
export const val = [TOP, UNREG_TOP_KEY]
`,
        expectedRules: ['CFG-TOPLEVEL-FROZEN-HOTKEY', 'CFG-UNREGISTERED-ENV'],
      },
      {
        name: 'hardcoded model literals outside allowlist vs require() skip',
        file: 'packages/commercial/src/model-literals.ts',
        code: `
const a = 'claude-sonnet-4-6'
const b = "gpt-6.3-astra"
const c = \`gemini-4-hydrogen\`
const d = 'deepseek-v4-flash'
const r = require('claude-fake-module')
export const models = [a, b, c, d, r]
`,
        expectedRules: [
          'CFG-NEW-HARDCODED-MODEL',
          'CFG-NEW-HARDCODED-MODEL',
          'CFG-NEW-HARDCODED-MODEL',
          'CFG-NEW-HARDCODED-MODEL',
        ],
      },
      {
        name: 'model literals inside allowlisted path are ignored',
        file: 'packages/protocol/src/engineModels.ts',
        code: `export const M = 'gpt-6.3-astra'\n`,
        expectedRules: [],
      },
    ]

    for (const c of cases) {
      const fastWithEnv = scanFileConfigRegistryWithDirectEnv(c.file, c.code, ctx, { prefilter: true })
      const fullWithEnv = scanFileConfigRegistryWithDirectEnv(c.file, c.code, ctx, { prefilter: false })
      assert.deepEqual(fastWithEnv, fullWithEnv, `${c.name}: scanFileConfigRegistryWithDirectEnv mismatch`)

      const fastOnly = scanFileConfigRegistry(c.file, c.code, ctx, { prefilter: true })
      const fullOnly = scanFileConfigRegistry(c.file, c.code, ctx, { prefilter: false })
      assert.deepEqual(fastOnly, fullOnly, `${c.name}: scanFileConfigRegistry mismatch`)

      const fastDirect = countDirectProcessEnvInFile(c.file, c.code, { prefilter: true })
      const fullDirect = countDirectProcessEnvInFile(c.file, c.code, { prefilter: false })
      assert.deepEqual(fastDirect, fullDirect, `${c.name}: countDirectProcessEnvInFile mismatch`)

      assert.deepEqual(
        fastOnly.map((f) => f.ruleId),
        c.expectedRules,
        `${c.name}: unexpected ruleIds`,
      )
    }
  })
})

describe('real repository prefilter parity (prefilter: true === prefilter: false)', () => {
  test('check-security-sast and check-config-registry produce bit-identical findings across repo slice or full repo', async () => {
    const fullMode = process.env.OC_FULL_PARITY === '1'
    const sastBaselineFiles = loadBaselineFileSet(SAST_BASELINE_REL_PATH)
    const configBaselineFiles = loadBaselineFileSet(CONFIG_BASELINE_REL_PATH)

    const allSastFiles = discoverSastFiles(REPO_ROOT)
    const sastSlice = selectParityFiles(allSastFiles, sastBaselineFiles, 12, fullMode)
    for (const f of sastBaselineFiles) {
      if (allSastFiles.includes(f)) assert.ok(sastSlice.includes(f), `missing SAST baseline file ${f}`)
    }

    const ctx = extractSpecsFromRoot(REPO_ROOT)
    const workerCtx = { knownEnvKeys: ctx.knownEnvKeys, hotkeyEnvKeys: ctx.hotkeyEnvKeys }
    const allConfigFiles = discoverConfigFiles(REPO_ROOT)
    const configSlice = selectParityFiles(allConfigFiles, configBaselineFiles, 12, fullMode)
    for (const f of configBaselineFiles) {
      if (allConfigFiles.includes(f)) assert.ok(configSlice.includes(f), `missing Config baseline file ${f}`)
    }

    const maxWorkers = fullMode ? 12 : 8
    const workers = Math.max(1, Math.min(maxWorkers, os.availableParallelism?.() ?? 2))
    const t0 = Date.now()
    const mismatches = await runParallelParity({
      sastFiles: sastSlice,
      configFiles: configSlice,
      workerCtx,
      workers,
    })
    const ms = Date.now() - t0

    assert.equal(
      mismatches.length,
      0,
      mismatches.map((m) => `${m.gate} mismatch in ${m.file}:\nfast=${m.fastJson}\nfull=${m.fullJson}`).join('\n'),
    )

    console.log(
      `[parity] mode=${fullMode ? 'full' : 'ci-slice'} workers=${workers} sastFiles=${sastSlice.length}/${allSastFiles.length} configFiles=${configSlice.length}/${allConfigFiles.length} mismatches=0 (${ms}ms)`,
    )
  })
})
