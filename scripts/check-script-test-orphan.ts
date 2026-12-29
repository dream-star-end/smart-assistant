#!/usr/bin/env tsx
// Run from repo root. Count explicit runner arguments, not paths filters,
// typechecks or filename substrings. Never execute the scanned commands.
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Block, NodeArray, Statement } from 'typescript'
import { parse as parseYaml } from 'yaml'

// Avoid loading the compiler in runs with no candidate wrappers. Node caches it after first use.
const load = createRequire(import.meta.url)
const compiler = (): typeof import('typescript') => load('typescript')

const dir = 'scripts/__tests__'
const allowlist = 'scripts/script-test-orphan-allowlist.json'
function discover(root: string) {
  const base = join(root, dir)
  return new Set(
    readdirSync(base, { recursive: true, withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() && /\.(?:test\.(?:ts|mjs|py|sh)|node-test\.mjs)$/.test(entry.name),
      )
      .map((entry) => relative(base, join(entry.parentPath, entry.name)).split(sep).join('/'))
      .sort(),
  )
}

type Register = (arg: string, follow?: boolean) => void

// Follow one statically verifiable edge: ops test -> checked sibling script.
// Only inspect unconditional first statements, never fixtures, conditionals or skipped tests.
function binding(stmt: Statement | undefined) {
  const ts = compiler()
  if (!stmt || !ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const))
    return
  const { declarations } = stmt.declarationList
  const [decl] = declarations
  if (declarations.length === 1 && ts.isIdentifier(decl.name) && decl.initializer) {
    return { name: decl.name.text, value: decl.initializer }
  }
}

function checkedSpawn(block: Block, base: string) {
  const ts = compiler()
  const result = binding(block.statements[0])
  if (
    !result ||
    !ts.isCallExpression(result.value) ||
    result.value.expression.getText() !== 'spawnSync'
  )
    return
  const [cmd, args] = result.value.arguments
  if (!cmd || !args || !ts.isArrayLiteralExpression(args) || args.elements.length !== 1) return
  const file = args.elements[0]
  if (
    !ts.isCallExpression(file) ||
    file.expression.getText() !== 'path.join' ||
    file.arguments.length !== 2 ||
    file.arguments[0].getText() !== base
  )
    return
  // A spawn without checking the process result is not an execution proof.
  const check = block.statements.find((stmt) => !ts.isVariableStatement(stmt))
  if (!check || !ts.isExpressionStatement(check) || !ts.isCallExpression(check.expression)) return
  const {
    expression,
    arguments: [status, zero],
  } = check.expression
  if (
    expression.getText() !== 'assert.equal' ||
    status?.getText() !== `${result.name}.status` ||
    zero?.getText() !== '0'
  )
    return
  return [cmd, file.arguments[1]]
}

function wrapperBase(statements: NodeArray<Statement>) {
  const ts = compiler()
  const imports = new Map<string, string>()
  for (const stmt of statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const clause = stmt.importClause
    if (!clause || clause.isTypeOnly) continue
    if (clause.name && ['assert', 'path'].includes(clause.name.text))
      imports.set(clause.name.text, stmt.moduleSpecifier.text)
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const item of clause.namedBindings.elements) {
        if (!item.propertyName && !item.isTypeOnly)
          imports.set(item.name.text, stmt.moduleSpecifier.text)
      }
    }
  }
  if (
    imports.get('test') !== 'node:test' ||
    imports.get('spawnSync') !== 'node:child_process' ||
    imports.get('path') !== 'node:path' ||
    imports.get('fileURLToPath') !== 'node:url' ||
    imports.get('assert') !== 'node:assert/strict'
  )
    return
  return statements
    .map(binding)
    .find((b) => b?.value.getText() === 'path.dirname(fileURLToPath(import.meta.url))')?.name
}

function firstLaunch(body: Block, base: string, launchers: Set<string>) {
  const ts = compiler()
  const first = body.statements[0]
  if (!first) return
  let action = binding(first)?.value
  if (
    ts.isExpressionStatement(first) &&
    ts.isCallExpression(first.expression) &&
    first.expression.expression.getText() === 'assert.match'
  )
    action = first.expression.arguments[0]
  return action && ts.isCallExpression(action) && launchers.has(action.expression.getText())
    ? action.arguments
    : checkedSpawn(body, base)
}

function scanWrapper(name: string, source: string, register: Register) {
  if (!source.includes('spawnSync') || !/\.test\.(py|sh)\b/.test(source)) return
  const ts = compiler()
  const { statements } = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true)
  const base = wrapperBase(statements)
  if (!base) return
  const launchers = new Set<string>()
  for (const stmt of statements) {
    if (
      !ts.isFunctionDeclaration(stmt) ||
      !stmt.name ||
      !stmt.body ||
      stmt.asteriskToken ||
      stmt.parameters.length !== 2
    )
      continue
    const pair = checkedSpawn(stmt.body, base)
    if (pair?.every((arg, i) => arg.getText() === stmt.parameters[i].name.getText())) {
      launchers.add(stmt.name.text)
    }
  }
  for (const stmt of statements) {
    if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) continue
    const call = stmt.expression
    if (
      call.expression.getText() !== 'test' ||
      call.arguments.length !== 2 ||
      !ts.isStringLiteral(call.arguments[0])
    )
      continue
    const callback = call.arguments[1]
    if (!ts.isArrowFunction(callback) || !ts.isBlock(callback.body) || callback.parameters.length)
      continue
    const pair = firstLaunch(callback.body, base, launchers)
    if (!pair || pair.length !== 2 || !ts.isStringLiteral(pair[0]) || !ts.isStringLiteral(pair[1]))
      continue
    const runner = pair[0].text
    const leaf = pair[1].text
    const ext = /^(python3|python)$/.test(runner) ? 'py' : /^(bash|sh)$/.test(runner) ? 'sh' : null
    if (ext && /^[\w-]+\.test\.(py|sh)$/.test(leaf) && leaf.endsWith(`.${ext}`)) {
      register(join(dir, dirname(name), leaf).split(sep).join('/'))
    }
  }
}

function scanCommands(source: string, register: Register, ops = false) {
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
      const follow =
        ops &&
        (index === 0 ||
          (runner === 'node' &&
            args.slice(0, index).join(' ') === '--import tsx .github/scripts/ops-unit.mjs'))
      for (const arg of args.slice(index + 1)) register(arg, follow)
    } else {
      const script = args.find((arg) => !arg.startsWith('-'))
      if (script) register(script)
    }
  }
}

export function checkScriptTests(root: string) {
  const read = (path: string) => readFileSync(join(root, path), 'utf8')
  const tests = discover(root)
  const wired = new Set<string>()

  function register(arg: string, follow = false) {
    const path = arg.replace(/^['"]|['"]$/g, '').replace(/^\.\//, '')
    if (!path.startsWith(`${dir}/`)) return
    const name = path.slice(dir.length + 1)
    if (!tests.has(name)) return
    wired.add(name)
    if (follow && name.endsWith('.test.ts')) {
      scanWrapper(name, read(join(dir, name)), register)
    }
  }

  const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
  for (const [name, script] of Object.entries(pkg.scripts))
    scanCommands(script, register, name === 'test:v5:ops')

  type Workflow = { jobs?: Record<string, { steps?: { run?: string }[] }> }
  for (const file of readdirSync(join(root, '.github/workflows'))) {
    if (!/\.ya?ml$/.test(file)) continue
    const source = read(join('.github/workflows', file))
    if (!source.includes(`${dir}/`)) continue
    const workflow = parseYaml(source) as Workflow
    for (const job of Object.values(workflow.jobs ?? {})) {
      for (const step of job.steps ?? []) if (step.run) scanCommands(step.run, register)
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
    if (typeof reason !== 'string' || !reason.trim())
      errors.push(`missing allowlist reason: ${name}`)
    if (!tests.has(name)) errors.push(`deleted: remove from ${allowlist}: ${name}`)
    else if (wired.has(name)) errors.push(`already wired: remove from ${allowlist}: ${name}`)
  }
  for (const name of tests) {
    if (!wired.has(name) && !Object.hasOwn(entries, name)) {
      errors.push(`orphan: wire ${dir}/${name} into test:v5:ops`)
    }
  }
  return { total: tests.size, wired: wired.size, allowlisted: Object.keys(entries).length, errors }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { total, wired, allowlisted, errors } = checkScriptTests(process.cwd())
  if (errors.length) {
    console.error(`[script-test-orphan] FAIL\n${errors.join('\n')}`)
    process.exitCode = 1
  } else {
    console.log(
      '[script-test-orphan] PASS total=%d wired=%d allowlisted=%d',
      total,
      wired,
      allowlisted,
    )
  }
}
