#!/usr/bin/env tsx
// Run from repo root. Count explicit runner arguments, not paths filters,
// typechecks or filename substrings. Never execute the scanned commands.
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'

const dir = 'scripts/__tests__'
const allowlist = 'scripts/script-test-orphan-allowlist.json'
const read = (path: string) => readFileSync(path, 'utf8')
const tests = new Set(
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && /\.(?:test\.(?:ts|mjs|py|sh)|node-test\.mjs)$/.test(entry.name),
    )
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort(),
)
const wired = new Set<string>()

function register(arg: string) {
  const path = arg.replace(/^['"]|['"]$/g, '').replace(/^\.\//, '')
  if (!path.startsWith(`${dir}/`)) return
  const name = path.slice(dir.length + 1)
  if (tests.has(name)) wired.add(name)
}

function scanCommands(source: string) {
  const commands = source.replace(/\\\r?\n/g, ' ').replace(/(^|[ \t])#.*$/gm, ' ')
  for (const command of commands.split(/&&|\|\||[;\n|]/)) {
    const args = command
      .trim()
      .replace(/^\(\s*/, '')
      .replace(/\s*\)$/, '')
      .split(/\s+/)
    while (/^\w+=/.test(args[0])) args.shift()
    if (args[0] === 'npx') args.shift()
    const runner = args.shift()
    if (!runner || !['tsx', 'node', 'python3', 'python', 'bash', 'sh'].includes(runner)) continue
    // Direct invocations have one script operand; node/tsx --test can take many.
    const index = args.indexOf('--test')
    if (index >= 0 && (runner === 'node' || runner === 'tsx')) {
      for (const arg of args.slice(index + 1)) register(arg)
    } else {
      const script = args.find((arg) => !arg.startsWith('-'))
      if (script) register(script)
    }
  }
}

const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
for (const script of Object.values(pkg.scripts)) scanCommands(script)

type Workflow = { jobs?: Record<string, { steps?: { run?: string }[] }> }
for (const file of readdirSync('.github/workflows')) {
  if (!/\.ya?ml$/.test(file)) continue
  const source = read(join('.github/workflows', file))
  if (!source.includes(`${dir}/`)) continue
  const workflow = parseYaml(source) as Workflow
  for (const job of Object.values(workflow.jobs ?? {})) {
    for (const step of job.steps ?? []) if (step.run) scanCommands(step.run)
  }
}

// RawGateSpec = [id, script, args?, needsBase?]. Only the script is executed.
const fast = read('scripts/run-governance-fast.ts')
for (const match of fast.matchAll(/^\s*\[\s*['"][^'"]+['"]\s*,\s*['"]([^'"]+)['"]/gm)) {
  register(match[1])
}

const entries: unknown = JSON.parse(read(allowlist))
if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
  throw new Error(`${allowlist}: expected { "relative test path": "reason" }`)
}
const errors: string[] = []
for (const [name, reason] of Object.entries(entries)) {
  if (typeof reason !== 'string' || !reason.trim()) errors.push(`missing allowlist reason: ${name}`)
  if (!tests.has(name)) errors.push(`deleted: remove from ${allowlist}: ${name}`)
  else if (wired.has(name)) errors.push(`already wired: remove from ${allowlist}: ${name}`)
}
for (const name of tests) {
  if (!wired.has(name) && !Object.hasOwn(entries, name)) {
    errors.push(`orphan: wire ${dir}/${name} into test:v5:ops`)
  }
}
if (errors.length) {
  console.error(`[script-test-orphan] FAIL\n${errors.join('\n')}`)
  process.exitCode = 1
} else {
  console.log(
    '[script-test-orphan] PASS total=%d wired=%d allowlisted=%d',
    tests.size,
    wired.size,
    Object.keys(entries).length,
  )
}
