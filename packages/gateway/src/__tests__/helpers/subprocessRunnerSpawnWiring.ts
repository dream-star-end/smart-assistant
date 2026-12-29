/**
 * CCB spawn wiring oracle: bind the unique spawnOpts inside the real start
 * path, and run a real default LocalBackend child that prints whitelist env.
 * Not a generic reviewer — only the session/trace spawn contract.
 */
import './subprocessRunnerSpawnEnvIsolate.js'

import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import type { OpenClaudeConfig } from '@openclaude/storage'
import {
  SubprocessRunner,
  __setCcbSpawnForTests,
} from '../../subprocessRunner.js'

export const builderSource = readFileSync(new URL('../../engine/runner/spawnEnvBuilder.ts', import.meta.url), 'utf8')

const FIXTURE_ENTRY = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'ccb-spawn-env-probe.js',
)
const FIXTURE_DIR = dirname(FIXTURE_ENTRY)

export const PARENT_WRONG = {
  OC_SESSION_KEY: 'a9-parent-oc-session',
  OPENCLAUDE_SESSION_KEY: 'a9-parent-openclaude-session',
  OPENCLAUDE_TRACE_ID: 'a9-parent-trace',
} as const

export const PROVIDER_WRONG = {
  OC_SESSION_KEY: 'a9-provider-oc-session',
  OPENCLAUDE_SESSION_KEY: 'a9-provider-openclaude-session',
  OPENCLAUDE_TRACE_ID: 'a9-provider-trace',
  OCV5_A9_CASE: '',
} as const

export type CcbSpawnWiring = {
  startMethodName: string
  spawnOptsName: string
  providerSpreadIndex: number
  ocSessionKeyIndex: number
  openclaudeSessionKeyIndex: number
  ocSessionKeyCount: number
  traceHelperSpreadIndex: number
  traceHelperSpreadCount: number
}

export class SpawnWiringError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SpawnWiringError'
  }
}

export type SpawnEnvProbe = {
  marker: string
  pid: number
  ppid: number
  case: string
  OC_SESSION_KEY: string | null
  OPENCLAUDE_SESSION_KEY: string | null
  OPENCLAUDE_TRACE_ID: string | null
  OPENCLAUDE_TRACE_ID_PRESENT: boolean
}

function methodName(member: ts.ClassElement): string | undefined {
  if (!ts.isMethodDeclaration(member) || !member.name) return undefined
  if (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) || ts.isPrivateIdentifier(member.name)) {
    return member.name.text
  }
  return undefined
}

function containingMethod(node: ts.Node): ts.MethodDeclaration | undefined {
  let cur: ts.Node | undefined = node.parent
  while (cur) {
    if (ts.isMethodDeclaration(cur)) return cur
    if (ts.isClassDeclaration(cur) || ts.isSourceFile(cur)) return undefined
    cur = cur.parent
  }
  return undefined
}

function containingClass(node: ts.Node): ts.ClassDeclaration | undefined {
  let cur: ts.Node | undefined = node.parent
  while (cur) {
    if (ts.isClassDeclaration(cur)) return cur
    if (ts.isSourceFile(cur)) return undefined
    cur = cur.parent
  }
  return undefined
}

function className(cls: ts.ClassDeclaration): string | undefined {
  return cls.name?.text
}

function isBuilderOptsAccess(expr: ts.Expression, field: string): boolean {
  return (
    ts.isPropertyAccessExpression(expr)
    && expr.name.text === field
    && isIdentifierNamed(expr.expression, 'opts')
  )
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  return undefined
}

function isIdentifierNamed(expr: ts.Expression, name: string): boolean {
  return ts.isIdentifier(expr) && expr.text === name
}

function isTraceHelperCall(expr: ts.Expression): boolean {
  if (!ts.isCallExpression(expr)) return false
  if (!isIdentifierNamed(expr.expression, '_buildCcbSpawnTraceEnv')) return false
  if (expr.arguments.length !== 1) return false
  return isBuilderOptsAccess(expr.arguments[0]!, 'traceId')
}

function isBackendSpawnOf(expr: ts.Expression, spawnOptsName: string): expr is ts.CallExpression {
  if (!ts.isCallExpression(expr)) return false
  if (expr.arguments.length !== 1) return false
  if (!isIdentifierNamed(expr.arguments[0]!, spawnOptsName)) return false
  if (!ts.isPropertyAccessExpression(expr.expression)) return false
  if (expr.expression.name.text !== 'spawn') return false
  return isIdentifierNamed(expr.expression.expression, 'backend')
}

function startCallsInternal(startMethod: ts.MethodDeclaration): boolean {
  let ok = false
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.expression.kind === ts.SyntaxKind.ThisKeyword
      && ts.isIdentifier(node.expression.name)
      && node.expression.name.text === '_startInternal'
    ) {
      ok = true
    }
    ts.forEachChild(node, visit)
  }
  if (startMethod.body) visit(startMethod.body)
  return ok
}

function defaultBackendSpawnCount(method: ts.MethodDeclaration, spawnOptsName: string): number {
  let count = 0
  const visit = (node: ts.Node): void => {
    if (ts.isConditionalExpression(node) && isBackendSpawnOf(node.whenFalse, spawnOptsName)) {
      count += 1
    }
    if (
      ts.isIfStatement(node)
      && node.elseStatement
      && ts.isExpressionStatement(node.elseStatement)
      && isBackendSpawnOf(node.elseStatement.expression, spawnOptsName)
    ) {
      count += 1
    }
    ts.forEachChild(node, visit)
  }
  if (method.body) visit(method.body)
  return count
}

// Require the default local branch to pass the runner's own options to the
// real builder and use its exact spawnOpts, not a test-only lookalike.
function usesSpawnBuilder(owner: ts.MethodDeclaration, sf: ts.SourceFile): boolean {
  const calls: ts.CallExpression[] = []
  const assignments: ts.BinaryExpression[] = []
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && isIdentifierNamed(node.expression, 'assembleRunnerSpawnOpts')) {
      calls.push(node)
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && isIdentifierNamed(node.left, 'spawnOpts')) assignments.push(node)
    ts.forEachChild(node, visit)
  }
  visit(owner)
  if (calls.length !== 1 || assignments.length !== 2) return false
  const call = calls[0]!
  const decl = call.parent
  const input = call.arguments[0]
  if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name)
    || !input || !ts.isObjectLiteralExpression(input)) return false
  const options = input.properties.filter((prop) => ts.isPropertyAssignment(prop)
    && propertyNameText(prop.name) === 'opts')
  if (options.length !== 1 || options[0]!.getText(sf) !== 'opts: this.opts') return false
  const block = decl.parent.parent.parent
  if (!ts.isBlock(block) || !ts.isIfStatement(block.parent) || block.parent.elseStatement !== block
    || block.parent.expression.getText(sf) !== 'this.opts.cc5BridgePort') return false
  const local = assignments.filter((assignment) => assignment.parent.parent === block)
  return local.length === 1 && local[0]!.right.getText(sf) === `${decl.name.text}.spawnOpts`
}

function inspectBuilderEnv(source: string): ts.ObjectLiteralExpression | undefined {
  const sf = ts.createSourceFile('spawnEnvBuilder.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const builders = sf.statements.filter(ts.isFunctionDeclaration)
    .filter(fn => fn.name?.text === 'assembleRunnerSpawnOpts')
  const body = builders[0]?.body
  if (builders.length !== 1 || !body) return undefined
  const declarations = body.statements.filter(ts.isVariableStatement)
    .flatMap(stmt => [...stmt.declarationList.declarations])
  if (!declarations.some(decl => decl.initializer?.getText(sf) === 'input'
    && ts.isObjectBindingPattern(decl.name)
    && decl.name.elements.some(el => el.getText(sf) === 'opts'))) return undefined
  const maps = declarations.filter(decl => decl.name.getText(sf) === 'envMap')
  const env = maps[0]?.initializer
  if (maps.length !== 1 || !env || !ts.isObjectLiteralExpression(env)) return undefined
  const returns = body.statements.filter(ts.isReturnStatement)
  const result = returns[0]?.expression
  if (returns.length !== 1 || !result || !ts.isObjectLiteralExpression(result)) return undefined
  const spawn = result.properties.find(prop => prop.name?.getText(sf) === 'spawnOpts')
  if (!spawn || !ts.isPropertyAssignment(spawn) || !ts.isObjectLiteralExpression(spawn.initializer)) return undefined
  return spawn.initializer.properties.some(prop => prop.getText(sf) === 'env: envMap') ? env : undefined
}

export function inspectCcbSpawnWiring(
  source: string,
  builder = builderSource,
): { ok: true; wiring: CcbSpawnWiring } | { ok: false; reason: string } {
  const sf = ts.createSourceFile(
    'subprocessRunner.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  )

  const runnerClasses: ts.ClassDeclaration[] = []
  const visitClasses = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && className(node) === 'SubprocessRunner') {
      runnerClasses.push(node)
    }
    ts.forEachChild(node, visitClasses)
  }
  visitClasses(sf)
  if (runnerClasses.length !== 1) {
    return { ok: false, reason: `expected exactly one SubprocessRunner class, got ${runnerClasses.length}` }
  }
  const runnerClass = runnerClasses[0]!

  const methods = new Map<string, ts.MethodDeclaration>()
  for (const member of runnerClass.members) {
    const name = methodName(member)
    if (!name || !ts.isMethodDeclaration(member)) continue
    if (methods.has(name)) {
      return { ok: false, reason: `SubprocessRunner method ${name} is ambiguous` }
    }
    methods.set(name, member)
  }
  const startMethod = methods.get('start')
  if (!startMethod) return { ok: false, reason: 'SubprocessRunner.start() not found' }

  const spawnOptsDecls: ts.VariableDeclaration[] = []
  const visitDecls = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'spawnOpts') {
      const cls = containingClass(node)
      const method = containingMethod(node)
      if (cls === runnerClass && method) spawnOptsDecls.push(node)
    }
    ts.forEachChild(node, visitDecls)
  }
  visitDecls(runnerClass)
  if (spawnOptsDecls.length !== 1) {
    return {
      ok: false,
      reason: `expected unique spawnOpts in SubprocessRunner start path, got ${spawnOptsDecls.length}`,
    }
  }
  const spawnOptsDecl = spawnOptsDecls[0]!
  const owner = containingMethod(spawnOptsDecl)
  if (!owner) return { ok: false, reason: 'spawnOpts is not inside a method' }
  const ownerName = methodName(owner)
  if (ownerName !== 'start' && ownerName !== '_startInternal') {
    return { ok: false, reason: `spawnOpts is in ${ownerName ?? '<unknown>'}, not the start path` }
  }
  if (ownerName === '_startInternal' && !startCallsInternal(startMethod)) {
    return { ok: false, reason: 'start() does not call _startInternal(); spawnOpts is not on the real start path' }
  }

  if (spawnOptsDecl.initializer || !usesSpawnBuilder(owner, sf)) {
    return { ok: false, reason: 'expected exactly one default spawnOpts object from assembleRunnerSpawnOpts using this.opts' }
  }
  const env = inspectBuilderEnv(builder)
  if (!env) return { ok: false, reason: 'spawnOpts.env must use the builder envMap with input.opts' }

  let providerSpreadIndex = -1
  let ocSessionKeyIndex = -1
  let openclaudeSessionKeyIndex = -1
  let ocSessionKeyCount = 0
  const traceHelperSpreadIndices: number[] = []
  let ocSessionFromSessionKey = false
  let openclaudeSessionFromSessionKey = false

  env.properties.forEach((prop, index) => {
    if (ts.isSpreadAssignment(prop)) {
      if (prop.expression.getText() === 'input.finalizedProviderEnv') {
        providerSpreadIndex = index
      }
      if (isTraceHelperCall(prop.expression)) {
        traceHelperSpreadIndices.push(index)
      }
      return
    }
    if (!ts.isPropertyAssignment(prop)) return
    const name = propertyNameText(prop.name)
    if (name === 'OC_SESSION_KEY') {
      ocSessionKeyCount += 1
      ocSessionKeyIndex = index
      ocSessionFromSessionKey = isBuilderOptsAccess(prop.initializer, 'sessionKey')
    }
    if (name === 'OPENCLAUDE_SESSION_KEY') {
      openclaudeSessionKeyIndex = index
      openclaudeSessionFromSessionKey = isBuilderOptsAccess(prop.initializer, 'sessionKey')
    }
  })

  if (providerSpreadIndex < 0) {
    return { ok: false, reason: 'spawnOpts.env does not spread finalizedProviderEnv' }
  }
  if (ocSessionKeyCount !== 1) {
    return { ok: false, reason: `OC_SESSION_KEY must appear exactly once in spawnOpts.env (got ${ocSessionKeyCount})` }
  }
  if (ocSessionKeyIndex < 0 || openclaudeSessionKeyIndex < 0) {
    return { ok: false, reason: 'session alias properties missing from spawnOpts.env' }
  }
  if (!ocSessionFromSessionKey || !openclaudeSessionFromSessionKey) {
    return { ok: false, reason: 'session aliases must both be opts.sessionKey' }
  }
  if (ocSessionKeyIndex <= providerSpreadIndex || openclaudeSessionKeyIndex <= providerSpreadIndex) {
    return { ok: false, reason: 'finalizedProviderEnv must spread before both session aliases' }
  }
  if (traceHelperSpreadIndices.length !== 1) {
    return {
      ok: false,
      reason: `spawnOpts.env must directly spread _buildCcbSpawnTraceEnv(opts.traceId) exactly once (got ${traceHelperSpreadIndices.length})`,
    }
  }

  const spawnCount = defaultBackendSpawnCount(owner, 'spawnOpts')
  if (spawnCount !== 1) {
    return {
      ok: false,
      reason: `default backend.spawn(spawnOpts) must appear exactly once in ${ownerName} (got ${spawnCount})`,
    }
  }

  return {
    ok: true,
    wiring: {
      startMethodName: ownerName,
      spawnOptsName: 'spawnOpts',
      providerSpreadIndex,
      ocSessionKeyIndex,
      openclaudeSessionKeyIndex,
      ocSessionKeyCount,
      traceHelperSpreadIndex: traceHelperSpreadIndices[0]!,
      traceHelperSpreadCount: 1,
    },
  }
}

export function assertCcbSpawnWiring(source: string): CcbSpawnWiring {
  const result = inspectCcbSpawnWiring(source)
  if (!result.ok) throw new SpawnWiringError(result.reason)
  return result.wiring
}

function replaceOnce(source: string, needle: string, replacement: string, label: string): string {
  const idx = source.indexOf(needle)
  if (idx < 0) throw new Error(`${label}: needle not found`)
  if (source.indexOf(needle, idx + needle.length) >= 0) throw new Error(`${label}: needle is not unique`)
  return source.slice(0, idx) + replacement + source.slice(idx + needle.length)
}

const TRACE_SPREAD = '..._buildCcbSpawnTraceEnv(opts.traceId),'
const PROVIDER_THEN_ALIASES = [
  '    ...input.finalizedProviderEnv,',
  '    OC_SESSION_KEY: opts.sessionKey,',
  '    OPENCLAUDE_SESSION_KEY: opts.sessionKey,',
].join('\n')
const ALIASES_THEN_PROVIDER = [
  '    OC_SESSION_KEY: opts.sessionKey,',
  '    OPENCLAUDE_SESSION_KEY: opts.sessionKey,',
  '    ...input.finalizedProviderEnv,',
].join('\n')

export function variantDeleteTraceHelper(source: string): string {
  return replaceOnce(source, TRACE_SPREAD, '', 'delete-trace-helper')
}

export function variantDuplicateTraceHelper(source: string): string {
  return replaceOnce(source, TRACE_SPREAD, `${TRACE_SPREAD}\n          ${TRACE_SPREAD}`, 'duplicate-trace-helper')
}

export function variantWrongSessionAlias(source: string): string {
  return replaceOnce(
    source,
    PROVIDER_THEN_ALIASES,
    PROVIDER_THEN_ALIASES.replace('OC_SESSION_KEY: opts.sessionKey,', 'OC_SESSION_KEY: opts.sessionId,'),
    'wrong-session-alias',
  )
}

export function variantProviderAfterSession(source: string): string {
  return replaceOnce(source, PROVIDER_THEN_ALIASES, ALIASES_THEN_PROVIDER, 'provider-after-session')
}

function parseProbeLine(line: string): SpawnEnvProbe | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const row = parsed as Record<string, unknown>
  if (row.marker !== 'OCV5-213-A9-SPAWN-ENV') return null
  if (typeof row.pid !== 'number' || typeof row.ppid !== 'number') return null
  if (typeof row.case !== 'string') return null
  if (typeof row.OPENCLAUDE_TRACE_ID_PRESENT !== 'boolean') return null
  const asStringOrNull = (value: unknown): string | null => {
    if (value === null) return null
    if (typeof value === 'string') return value
    return null
  }
  return {
    marker: 'OCV5-213-A9-SPAWN-ENV',
    pid: row.pid,
    ppid: row.ppid,
    case: row.case,
    OC_SESSION_KEY: asStringOrNull(row.OC_SESSION_KEY),
    OPENCLAUDE_SESSION_KEY: asStringOrNull(row.OPENCLAUDE_SESSION_KEY),
    OPENCLAUDE_TRACE_ID: asStringOrNull(row.OPENCLAUDE_TRACE_ID),
    OPENCLAUDE_TRACE_ID_PRESENT: row.OPENCLAUDE_TRACE_ID_PRESENT,
  }
}

function waitForProbe(
  runner: SubprocessRunner,
  caseMarker: string,
  timeoutMs = 8_000,
  signal?: AbortSignal,
): Promise<SpawnEnvProbe> {
  return new Promise((resolve, reject) => {
    let settled = false
    let stderr = ''
    const timer = setTimeout(() => {
      finish(new Error(`timed out waiting for spawn env probe case=${caseMarker}; stderr=${stderr.slice(0, 800)}`))
    }, timeoutMs)
    const onAbort = () => finish(new Error(`aborted spawn env probe case=${caseMarker}; stderr=${stderr.slice(0, 800)}`))
    signal?.addEventListener('abort', onAbort, { once: true })
    const finish = (err: Error | null, value?: SpawnEnvProbe) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      runner.off('stderr', onStderr)
      runner.off('exit', onExit)
      runner.off('error', onError)
      if (err) reject(err)
      else resolve(value!)
    }
    const consider = (chunk: string) => {
      stderr += chunk
      for (const line of stderr.split('\n')) {
        const probe = parseProbeLine(line)
        if (probe && probe.case === caseMarker) {
          finish(null, probe)
          return
        }
      }
    }
    const onStderr = (...args: unknown[]) => consider(String(args[0] ?? ''))
    const onExit = (...args: unknown[]) => {
      const info = (args[0] ?? {}) as { code?: number | null }
      setImmediate(() => {
        if (!settled) {
          finish(new Error(
            `child exited before probe case=${caseMarker} code=${info.code ?? 'null'} stderr=${stderr.slice(0, 800)}`,
          ))
        }
      })
    }
    const onError = (...args: unknown[]) => {
      finish(args[0] instanceof Error ? args[0] : new Error(String(args[0])))
    }
    runner.on('stderr', onStderr)
    runner.on('exit', onExit)
    runner.on('error', onError)
  })
}

/**
 * Hosts on Node < 22.6 (v5-dev, selfhost CI) reject `--experimental-strip-types`,
 * which SubprocessRunner passes to a `node` runtime (production containers run
 * Node 22). The probe entry is plain .js and needs no stripping, so on such a
 * host a PATH-first `node` shim drops only that flag and execs the real node:
 * argv building and the real LocalBackend spawn stay under test.
 */
function installStripTypesShim(): string | null {
  if (process.allowedNodeEnvironmentFlags.has('--experimental-strip-types')) return null
  const dir = mkdtempSync('/tmp/ocv5-441-node-shim-')
  const shim = join(dir, 'node')
  writeFileSync(
    shim,
    `#!/bin/sh\n[ "$1" = --experimental-strip-types ] && shift\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
  )
  chmodSync(shim, 0o755)
  return dir
}

export async function spawnAndReadChildEnv(input: {
  sessionKey: string
  traceId: string | undefined
  caseMarker: string
}): Promise<{ probe: SpawnEnvProbe; childPid: number }> {
  __setCcbSpawnForTests(null)
  const agentBaseDir = mkdtempSync('/tmp/ocv5-213-a9-cwd-')
  const saved: Record<string, string | undefined> = {
    OC_SESSION_KEY: process.env.OC_SESSION_KEY,
    OPENCLAUDE_SESSION_KEY: process.env.OPENCLAUDE_SESSION_KEY,
    OPENCLAUDE_TRACE_ID: process.env.OPENCLAUDE_TRACE_ID,
    PATH: process.env.PATH,
  }
  const shimDir = installStripTypesShim()
  if (shimDir) process.env.PATH = `${shimDir}:${process.env.PATH ?? ''}`
  process.env.OC_SESSION_KEY = PARENT_WRONG.OC_SESSION_KEY
  process.env.OPENCLAUDE_SESSION_KEY = PARENT_WRONG.OPENCLAUDE_SESSION_KEY
  process.env.OPENCLAUDE_TRACE_ID = PARENT_WRONG.OPENCLAUDE_TRACE_ID

  const config = {
    version: 1,
    provider: 'anthropic',
    gateway: { bind: '127.0.0.1', port: 18799, accessToken: 'a9-spawn-fixture-token' },
    auth: {
      mode: 'subscription',
      claudeCodePath: FIXTURE_DIR,
      claudeCodeEntry: FIXTURE_ENTRY,
      claudeCodeRuntime: 'node',
    },
    defaults: { model: 'none', permissionMode: 'default' },
    channels: { webchat: { enabled: true } },
    terminal: { type: 'local' },
  } as OpenClaudeConfig

  const runner = new SubprocessRunner({
    sessionKey: input.sessionKey,
    agentId: 'main',
    agentBaseDir,
    model: undefined,
    hermeticNoTools: true,
    traceId: input.traceId,
    providerEnvOverride: {
      OC_SESSION_KEY: PROVIDER_WRONG.OC_SESSION_KEY,
      OPENCLAUDE_SESSION_KEY: PROVIDER_WRONG.OPENCLAUDE_SESSION_KEY,
      OPENCLAUDE_TRACE_ID: PROVIDER_WRONG.OPENCLAUDE_TRACE_ID,
      OCV5_A9_CASE: input.caseMarker,
    },
    config,
  })

  const abort = new AbortController()
  try {
    const probePromise = waitForProbe(runner, input.caseMarker, 8_000, abort.signal)
    try {
      await runner.start()
    } catch (err) {
      abort.abort()
      throw err
    }
    const proc = (runner as unknown as { proc: { pid?: number } | null }).proc
    const childPid = proc?.pid
    if (typeof childPid !== 'number' || childPid <= 0) {
      abort.abort()
      throw new Error('default LocalBackend did not publish a real child pid')
    }
    const probe = await probePromise
    if (probe.pid === process.pid) {
      throw new Error(`child pid must differ from parent pid (${process.pid})`)
    }
    if (probe.pid !== childPid) {
      throw new Error(`probe pid ${probe.pid} does not match LocalBackend child pid ${childPid}`)
    }
    return { probe, childPid }
  } finally {
    abort.abort()
    try {
      await runner.shutdown()
    } catch {
      /* still restore env / dirs */
    }
    __setCcbSpawnForTests(null)
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(agentBaseDir, { recursive: true, force: true })
    if (shimDir) rmSync(shimDir, { recursive: true, force: true })
  }
}

export function assertNotInheritedWrongValues(probe: SpawnEnvProbe): void {
  const forbidden = new Set<string>([
    PARENT_WRONG.OC_SESSION_KEY,
    PARENT_WRONG.OPENCLAUDE_SESSION_KEY,
    PARENT_WRONG.OPENCLAUDE_TRACE_ID,
    PROVIDER_WRONG.OC_SESSION_KEY,
    PROVIDER_WRONG.OPENCLAUDE_SESSION_KEY,
    PROVIDER_WRONG.OPENCLAUDE_TRACE_ID,
  ])
  for (const value of [probe.OC_SESSION_KEY, probe.OPENCLAUDE_SESSION_KEY, probe.OPENCLAUDE_TRACE_ID]) {
    if (value !== null) assert.equal(forbidden.has(value), false, `child inherited synthetic wrong value ${value}`)
  }
}
