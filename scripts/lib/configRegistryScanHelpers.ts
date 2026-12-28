/**
 * Pure scanning & AST helper module for `scripts/check-config-registry.ts` (OCV5-1155).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { discoverPackagesProdFiles } from './prodFileDiscovery.js'

export const BASELINE_REL_PATH = 'arch/config-registry-baseline.json'

export type ConfigRegistryRuleId =
  | 'CFG-UNREGISTERED-ENV'
  | 'CFG-TOPLEVEL-FROZEN-HOTKEY'
  | 'CFG-L0-SECRET-LEAK'
  | 'CFG-NEW-HARDCODED-MODEL'
  | 'CFG-DIRECT-PROCESS-ENV-CEILING'

/**
 * Frozen repo-wide ceiling for direct `process.env.*` property/element/destructuring
 * accesses in non-entrypoint production files (pre-OCV5-1185 baseline; shrink-only).
 */
export const DEFAULT_DIRECT_PROCESS_ENV_NON_ENTRYPOINT_CEILING = 377

export const RATCHETED_RULES: ReadonlySet<string> = new Set([
  'CFG-UNREGISTERED-ENV',
  'CFG-TOPLEVEL-FROZEN-HOTKEY',
  'CFG-NEW-HARDCODED-MODEL',
])

export const ENV_KEY_NAME_RE = /^[A-Z][A-Z0-9_]{2,}$/
export const VITE_ENV_KEY_NAME_RE = /^VITE_[A-Z0-9_]+$/
export const MODEL_ID_RE = /^(claude|gpt|gemini|deepseek|glm|minimax|qwen|grok)-[a-z0-9._-]+$/i

export const DEFAULT_SENSITIVE_KEY_RE =
  /(secret|token|password|passwd|credential|bearer|authorization|api[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key|plan[_-]?key|kms|jwt|hmac|database[_-]?url|redis[_-]?url|ca[_-]?dir|tls[_-]?key|tls[_-]?cert|ssh[_-]?(?:identity|key|public[_-]?key|private[_-]?key)|key[_-]?file|nonce|ticket[_-]?keys)/i

export const MODEL_LITERAL_ALLOWLIST_PATHS: ReadonlySet<string> = new Set([
  'packages/commercial/src/platformDefaults.ts',
  'packages/protocol/src/engineModels.ts',
  'packages/protocol/src/staticKeyProviders.ts',
  'packages/protocol/src/collaboration.ts',
  'packages/gateway/src/actionPolicyEngine.ts',
  'packages/commercial/src/configRegistry/specs.ts',
])

export function isModelLiteralAllowlisted(relPosix: string): boolean {
  const norm = relPosix.replace(/\\/g, '/').replace(/^\.\//, '')
  return (
    MODEL_LITERAL_ALLOWLIST_PATHS.has(norm) ||
    norm.startsWith('packages/commercial/src/configRegistry/specs/')
  )
}

export function isConfigEntrypointFile(relPosix: string): boolean {
  const norm = relPosix.replace(/\\/g, '/').replace(/^\.\//, '')
  if (
    norm === 'packages/commercial/src/config.ts' ||
    norm.startsWith('packages/commercial/src/configRegistry/') ||
    norm.startsWith('packages/commercial/src/bootstrap/') ||
    norm === 'packages/commercial/src/egress/main.ts' ||
    norm === 'packages/gateway/src/server.ts' ||
    norm === 'packages/gateway/src/gatewayApplication.ts' ||
    norm.startsWith('packages/cli/src/')
  ) {
    return true
  }
  return /^packages\/(?:channels\/[^/]+|[^/]+)\/src\/(?:index|main|cli)\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(
    norm,
  )
}

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-types',
  'build',
  'coverage',
  '.git',
  '.vite',
  '.cache',
  'generated',
  '__tests__',
  '__smoke__',
  'test',
  'tests',
  'browser-tests',
  'evals',
  'fixtures',
  '__fixtures__',
  '__snapshots__',
  'vendor',
])

export interface ConfigRegistryScanOptions {
  prefilter?: boolean
}

const QUICK_ENV_PRECHECK_RE =
  /\bprocess\s*\??\.\s*env\b|\bimport\.meta\.env(?:\s*\??\.\s*VITE_|\s*\[|\s*[;,)}\n])|\benv\s*(?:\??\.\s*[A-Z][A-Z0-9_]{2,}|\[\s*['"`][A-Z][A-Z0-9_]{2,})|\}\s*=\s*(?:[\w$.]+\.)?env\b|\bProcessEnv\b|\bargs\s*\??\.\s*env\b/
const QUICK_MODEL_PRECHECK_RE =
  /['"`](?:claude|gpt|gemini|deepseek|glm|minimax|qwen|grok)-[a-z0-9._-]+['"`]/i

export interface ConfigRegistryFinding {
  ruleId: ConfigRegistryRuleId
  file: string
  line: number
  target: string
  detail: string
}

export interface ConfigRegistryBaseline {
  schemaVersion: 1
  summary: {
    totalEntries: number
    totalCount: number
    byRule: Record<string, number>
    directProcessEnvNonEntrypoint?: number
  }
  entries: Record<string, number>
}

export interface ConfigRegistryViolation {
  kind: 'l0-secret-leak' | 'new-or-grown' | 'baseline-raised' | 'direct-process-env-ceiling'
  ruleId: ConfigRegistryRuleId | string
  file: string
  line?: number
  actualCount: number
  allowedCount: number
  detail: string
}

export interface ExtractedSpecRecord {
  file: string
  id: string
  tier?: string
  sensitivity?: string
  envKey?: string
  l0GateEnvKey?: string
  settingKey?: string
  hasContainerProjection: boolean
  containerProjectionWireKey?: string
  line: number
}

export interface DirectProcessEnvHit {
  file: string
  line: number
  target: string
}

export interface ExtractedRegistryContext {
  knownEnvKeys: Set<string>
  hotkeyEnvKeys: Set<string>
  sensitiveKeyRe: RegExp
  specFindings: ConfigRegistryFinding[]
}

export function isProductionConfigSource(relPosix: string): boolean {
  const norm = relPosix.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(norm) || /\.d\.ts$/.test(norm)) return false
  if (/\.(test|spec|integ\.test|node-test)\.[cm]?[jt]sx?$/.test(norm)) return false
  if (/\.snapshot\.json$/i.test(norm)) return false
  if (
    /(^|\/)(node_modules|dist|dist-types|build|coverage|generated|__tests__|__smoke__|test|tests|browser-tests|evals|fixtures|__fixtures__|__snapshots__|vendor)\//.test(
      norm,
    )
  ) {
    return false
  }
  if (/^claude-code-best\//.test(norm) || /^packages\/[^/]+\/agent-sandbox\//.test(norm)) {
    return false
  }
  return !/(^|\/)agent-sandbox\/(platform-runtime|ccb-baseline|runtime|templates|skills)\//.test(
    norm,
  )
}

export function discoverProductionFiles(root: string): string[] {
  return discoverPackagesProdFiles({
    root,
    skipDirs: SKIP_DIRS,
    includeFile: isProductionConfigSource,
    fallbackRootSrc: false,
  })
}

export function buildLineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

export function lineAtOffset(starts: number[], pos: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (starts[mid]! <= pos) lo = mid + 1
    else hi = mid - 1
  }
  return lo + 1
}

export function unwrapExpr(node: ts.Expression): ts.Expression {
  let cur = node
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression
  }
  return cur
}

export function staticStringValue(node: ts.Expression | undefined): string | undefined {
  if (!node) return undefined
  const expr = unwrapExpr(node)
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text
  }
  return undefined
}

export function getPropertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text
  }
  return undefined
}

function isProcessEnvExpr(expr: ts.Expression): boolean {
  const u = unwrapExpr(expr)
  if (!ts.isPropertyAccessExpression(u) || u.name.text !== 'env') return false
  const recv = unwrapExpr(u.expression)
  if (ts.isIdentifier(recv) && recv.text === 'process') return true
  return (
    ts.isPropertyAccessExpression(recv) &&
    ts.isIdentifier(recv.expression) &&
    recv.expression.text === 'globalThis' &&
    recv.name.text === 'process'
  )
}

function isImportMetaEnvExpr(expr: ts.Expression): boolean {
  const u = unwrapExpr(expr)
  if (!ts.isPropertyAccessExpression(u) || u.name.text !== 'env') return false
  const recv = unwrapExpr(u.expression)
  return (
    ts.isMetaProperty(recv) &&
    recv.keywordToken === ts.SyntaxKind.ImportKeyword &&
    recv.name.text === 'meta'
  )
}

function isEnvParamType(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return false
  if (ts.isParenthesizedTypeNode(typeNode)) return isEnvParamType(typeNode.type)
  if (ts.isUnionTypeNode(typeNode)) return typeNode.types.some(isEnvParamType)
  if (ts.isTypeReferenceNode(typeNode)) {
    const tn = typeNode.typeName
    if (ts.isIdentifier(tn)) return tn.text === 'ProcessEnv'
    if (ts.isQualifiedName(tn)) return tn.right.text === 'ProcessEnv'
  }
  return false
}

function isHolderTypeWithEnv(typeNode: ts.TypeNode | undefined, text: string): boolean {
  if (!typeNode) return false
  if (isEnvParamType(typeNode)) return false
  const slice = text.slice(typeNode.pos, typeNode.end)
  return /\benv\??\s*:\s*(?:NodeJS\.)?ProcessEnv\b/.test(slice)
}

interface LexicalScope {
  envObjects: Set<string>
  envHolders: Set<string>
}

function cloneScope(s: LexicalScope): LexicalScope {
  return {
    envObjects: new Set(s.envObjects),
    envHolders: new Set(s.envHolders),
  }
}

export function countDirectProcessEnvInFile(
  relFile: string,
  text: string,
  options?: ConfigRegistryScanOptions,
): DirectProcessEnvHit[] {
  return scanFileConfigRegistryWithDirectEnv(relFile, text, null, options).directProcessEnvHits
}

export function scanFileConfigRegistryWithDirectEnv(
  relFile: string,
  text: string,
  ctx: Pick<ExtractedRegistryContext, 'knownEnvKeys' | 'hotkeyEnvKeys'> | null,
  options?: ConfigRegistryScanOptions,
): { findings: ConfigRegistryFinding[]; directProcessEnvHits: DirectProcessEnvHit[] } {
  const normFile = relFile.replace(/\\/g, '/')
  const usePrefilter = options?.prefilter !== false
  const hasEnvHint = ctx !== null && (!usePrefilter || QUICK_ENV_PRECHECK_RE.test(text))
  const checkModelLiterals =
    ctx !== null && !isModelLiteralAllowlisted(normFile) && (!usePrefilter || QUICK_MODEL_PRECHECK_RE.test(text))
  const checkDirectEnv =
    !isConfigEntrypointFile(normFile) && (!usePrefilter || /\bprocess\.env\b/.test(text))

  if (!hasEnvHint && !checkModelLiterals && !checkDirectEnv) {
    return { findings: [], directProcessEnvHits: [] }
  }

  let lineStarts: number[] | null = null
  const getLine = (pos: number): number => {
    if (!lineStarts) lineStarts = buildLineStarts(text)
    return lineAtOffset(lineStarts, pos)
  }

  const sf = ts.createSourceFile(
    normFile,
    text,
    ts.ScriptTarget.Latest,
    false,
    normFile.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )

  const findings: ConfigRegistryFinding[] = []
  const directProcessEnvHits: DirectProcessEnvHit[] = []
  const hasProcessEnvType = hasEnvHint && /\bProcessEnv\b/.test(text)
  const hasImportMeta = hasEnvHint && text.includes('import.meta')
  const hasProcessEnvExpr = (hasEnvHint || checkDirectEnv) && text.includes('process.env')

  const recordEnvRead = (
    envKey: string,
    pos: number,
    deferredDepth: number,
    isVite: boolean,
  ): void => {
    if (!ctx) return
    const valid = isVite ? VITE_ENV_KEY_NAME_RE.test(envKey) : ENV_KEY_NAME_RE.test(envKey)
    if (!valid) return
    const ln = getLine(pos)
    if (!ctx.knownEnvKeys.has(envKey)) {
      findings.push({
        ruleId: 'CFG-UNREGISTERED-ENV',
        file: normFile,
        line: ln,
        target: envKey,
        detail: `Unregistered env key "${envKey}" is not in ConfigRegistry KNOWN_ENV_KEYS`,
      })
    }
    if (deferredDepth === 0 && ctx.hotkeyEnvKeys.has(envKey)) {
      findings.push({
        ruleId: 'CFG-TOPLEVEL-FROZEN-HOTKEY',
        file: normFile,
        line: ln,
        target: envKey,
        detail: `Top-level (module-load) read of L1/L2 hot config key "${envKey}" freezes runtime updates`,
      })
    }
  }

  const isTrackedEnvObjectExpr = (expr: ts.Expression, scope: LexicalScope): boolean => {
    const u = unwrapExpr(expr)
    if (isProcessEnvExpr(u)) return true
    if (ts.isIdentifier(u) && scope.envObjects.has(u.text)) return true
    if (ts.isPropertyAccessExpression(u) && u.name.text === 'env') {
      const recv = unwrapExpr(u.expression)
      if (ts.isIdentifier(recv) && scope.envHolders.has(recv.text)) return true
    }
    return false
  }

  const collectFunctionScope = (
    fn: ts.SignatureDeclarationBase,
    parentScope: LexicalScope,
  ): LexicalScope => {
    if (
      !hasEnvHint ||
      (fn.parameters.length === 0 && parentScope.envObjects.size === 0 && parentScope.envHolders.size === 0)
    ) {
      return parentScope
    }
    let next: LexicalScope | null = null
    const ensureNext = (): LexicalScope => {
      if (!next) next = cloneScope(parentScope)
      return next
    }
    for (const p of fn.parameters) {
      if (ts.isIdentifier(p.name)) {
        const name = p.name.text
        if (name === 'env' || (hasProcessEnvType && isEnvParamType(p.type))) {
          const s = ensureNext()
          s.envObjects.add(name)
          s.envHolders.delete(name)
        } else if (name === 'args' || (hasProcessEnvType && isHolderTypeWithEnv(p.type, text))) {
          const s = ensureNext()
          s.envHolders.add(name)
          s.envObjects.delete(name)
        } else if (parentScope.envObjects.has(name) || parentScope.envHolders.has(name)) {
          const s = ensureNext()
          s.envObjects.delete(name)
          s.envHolders.delete(name)
        }
      } else if (ts.isObjectBindingPattern(p.name)) {
        for (const el of p.name.elements) {
          const prop = el.propertyName
            ? getPropertyNameText(el.propertyName)
            : ts.isIdentifier(el.name)
              ? el.name.text
              : undefined
          const local = ts.isIdentifier(el.name) ? el.name.text : undefined
          if (local && prop === 'env') {
            const s = ensureNext()
            s.envObjects.add(local)
            s.envHolders.delete(local)
          } else if (
            local &&
            (prop === 'args' || (hasProcessEnvType && isHolderTypeWithEnv(p.type, text)))
          ) {
            if (local === 'args') ensureNext().envHolders.add(local)
          } else if (local && (parentScope.envObjects.has(local) || parentScope.envHolders.has(local))) {
            const s = ensureNext()
            s.envObjects.delete(local)
            s.envHolders.delete(local)
          }
        }
      }
    }
    return next ?? parentScope
  }

  let curScope: LexicalScope = { envObjects: new Set(), envHolders: new Set() }
  let curDepth = 0

  const visit = (node: ts.Node): void => {
    const k = node.kind
    if (
      k === ts.SyntaxKind.InterfaceDeclaration ||
      k === ts.SyntaxKind.TypeAliasDeclaration ||
      k === ts.SyntaxKind.ImportDeclaration ||
      k === ts.SyntaxKind.ExportDeclaration ||
      ts.isTypeNode(node)
    ) {
      return
    }

    const checkEnvNodes = hasEnvHint || checkDirectEnv

    if (checkEnvNodes && k === ts.SyntaxKind.VariableDeclaration) {
      const vnode = node as ts.VariableDeclaration
      if (ts.isIdentifier(vnode.name)) {
        const local = vnode.name.text
        if (vnode.initializer) {
          const init = unwrapExpr(vnode.initializer)
          if (isTrackedEnvObjectExpr(init, curScope)) {
            curScope.envObjects.add(local)
          } else if (ts.isIdentifier(init) && curScope.envHolders.has(init.text)) {
            curScope.envHolders.add(local)
          } else {
            curScope.envObjects.delete(local)
            curScope.envHolders.delete(local)
          }
        }
      } else if (ts.isObjectBindingPattern(vnode.name) && vnode.initializer) {
        const init = unwrapExpr(vnode.initializer)
        const directProcEnv = checkDirectEnv && hasProcessEnvExpr && isProcessEnvExpr(init)
        const fromProcessOrTrackedEnv = directProcEnv || isTrackedEnvObjectExpr(init, curScope)
        const fromImportMetaEnv = hasImportMeta && isImportMetaEnvExpr(init)
        const fromHolder = ts.isIdentifier(init) && curScope.envHolders.has(init.text)

        for (const el of vnode.name.elements) {
          const prop = el.propertyName
            ? getPropertyNameText(el.propertyName)
            : ts.isIdentifier(el.name)
              ? el.name.text
              : undefined
          const local = ts.isIdentifier(el.name) ? el.name.text : undefined
          if ((fromProcessOrTrackedEnv || fromImportMetaEnv) && prop) {
            recordEnvRead(prop, el.pos, curDepth, fromImportMetaEnv)
            if (directProcEnv && ENV_KEY_NAME_RE.test(prop)) {
              directProcessEnvHits.push({ file: normFile, line: getLine(el.pos), target: prop })
            }
          }
          if (local) {
            if (fromHolder && prop === 'env') {
              curScope.envObjects.add(local)
            } else {
              curScope.envObjects.delete(local)
              curScope.envHolders.delete(local)
            }
          }
        }
      }
      if (vnode.initializer) visit(vnode.initializer)
      return
    }

    if (checkEnvNodes && k === ts.SyntaxKind.PropertyAccessExpression) {
      const pnode = node as ts.PropertyAccessExpression
      const key = pnode.name.text
      const target = pnode.expression
      if (hasImportMeta && isImportMetaEnvExpr(target)) {
        recordEnvRead(key, pnode.pos, curDepth, true)
        return
      }
      if (checkDirectEnv && hasProcessEnvExpr && isProcessEnvExpr(target)) {
        if (ENV_KEY_NAME_RE.test(key)) {
          directProcessEnvHits.push({ file: normFile, line: getLine(pnode.pos), target: key })
        }
        recordEnvRead(key, pnode.pos, curDepth, false)
        return
      }
      if (hasEnvHint && (hasProcessEnvExpr || curScope.envObjects.size > 0 || curScope.envHolders.size > 0) && isTrackedEnvObjectExpr(target, curScope)) {
        recordEnvRead(key, pnode.pos, curDepth, false)
        return
      }
    }

    if (checkEnvNodes && k === ts.SyntaxKind.ElementAccessExpression) {
      const enode = node as ts.ElementAccessExpression
      const arg = staticStringValue(enode.argumentExpression)
      if (arg !== undefined) {
        const target = enode.expression
        if (hasImportMeta && isImportMetaEnvExpr(target)) {
          recordEnvRead(arg, enode.pos, curDepth, true)
          return
        }
        if (checkDirectEnv && hasProcessEnvExpr && isProcessEnvExpr(target)) {
          if (ENV_KEY_NAME_RE.test(arg)) {
            directProcessEnvHits.push({ file: normFile, line: getLine(enode.pos), target: arg })
          }
          recordEnvRead(arg, enode.pos, curDepth, false)
          return
        }
        if (hasEnvHint && (hasProcessEnvExpr || curScope.envObjects.size > 0 || curScope.envHolders.size > 0) && isTrackedEnvObjectExpr(target, curScope)) {
          recordEnvRead(arg, enode.pos, curDepth, false)
          return
        }
      }
    }

    if (
      checkModelLiterals &&
      (k === ts.SyntaxKind.StringLiteral || k === ts.SyntaxKind.NoSubstitutionTemplateLiteral)
    ) {
      const lit = node as ts.StringLiteralLike
      if (MODEL_ID_RE.test(lit.text)) {
        findings.push({
          ruleId: 'CFG-NEW-HARDCODED-MODEL',
          file: normFile,
          line: getLine(lit.pos),
          target: lit.text,
          detail: `Hardcoded model ID literal "${lit.text}" outside allowlisted model catalog/defaults files`,
        })
      }
      return
    }

    if (k === ts.SyntaxKind.CallExpression) {
      const call = node as ts.CallExpression
      if (
        ts.isIdentifier(call.expression) &&
        call.expression.text === 'require' &&
        call.arguments.length === 1 &&
        (ts.isStringLiteral(call.arguments[0]!) ||
          ts.isNoSubstitutionTemplateLiteral(call.arguments[0]!))
      ) {
        return
      }
    }

    if (
      k === ts.SyntaxKind.FunctionDeclaration ||
      k === ts.SyntaxKind.FunctionExpression ||
      k === ts.SyntaxKind.ArrowFunction ||
      k === ts.SyntaxKind.MethodDeclaration ||
      k === ts.SyntaxKind.Constructor ||
      k === ts.SyntaxKind.GetAccessor ||
      k === ts.SyntaxKind.SetAccessor
    ) {
      const fn = node as ts.FunctionLikeDeclaration
      const prevScope = curScope
      const prevDepth = curDepth
      curScope = collectFunctionScope(fn, prevScope)
      curDepth = prevDepth + 1
      for (const p of fn.parameters) {
        if (p.initializer) visit(p.initializer)
      }
      if (fn.body) visit(fn.body)
      curScope = prevScope
      curDepth = prevDepth
      return
    }

    if (k === ts.SyntaxKind.PropertyDeclaration) {
      const pdecl = node as ts.PropertyDeclaration
      const isStatic = pdecl.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) ?? false
      if (pdecl.initializer) {
        const prevDepth = curDepth
        if (!isStatic) curDepth = prevDepth + 1
        visit(pdecl.initializer)
        curDepth = prevDepth
      }
      return
    }

    if (k === ts.SyntaxKind.Block) {
      if (hasEnvHint && (curScope.envObjects.size > 0 || curScope.envHolders.size > 0)) {
        const prevScope = curScope
        curScope = cloneScope(prevScope)
        ts.forEachChild(node, visit)
        curScope = prevScope
      } else {
        ts.forEachChild(node, visit)
      }
      return
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return { findings, directProcessEnvHits }
}

export function scanFileConfigRegistry(
  relFile: string,
  text: string,
  ctx: Pick<ExtractedRegistryContext, 'knownEnvKeys' | 'hotkeyEnvKeys'>,
  options?: ConfigRegistryScanOptions,
): ConfigRegistryFinding[] {
  return scanFileConfigRegistryWithDirectEnv(relFile, text, ctx, options).findings
}

export function scanFilesBatch(
  root: string,
  files: readonly string[],
  ctx: Pick<ExtractedRegistryContext, 'knownEnvKeys' | 'hotkeyEnvKeys'>,
  options?: ConfigRegistryScanOptions,
): { findings: ConfigRegistryFinding[]; directProcessEnvHits: DirectProcessEnvHit[] } {
  const findings: ConfigRegistryFinding[] = []
  const directProcessEnvHits: DirectProcessEnvHit[] = []
  for (const rel of files) {
    const res = scanFileConfigRegistryWithDirectEnv(rel, readFileSync(path.join(root, rel), 'utf8'), ctx, options)
    if (res.findings.length > 0) findings.push(...res.findings)
    if (res.directProcessEnvHits.length > 0) directProcessEnvHits.push(...res.directProcessEnvHits)
  }
  return { findings, directProcessEnvHits }
}
