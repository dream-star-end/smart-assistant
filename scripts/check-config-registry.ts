#!/usr/bin/env tsx
/**
 * OCV5-1155 — Wave 1 Incremental Ratchet Static Gate for Config Governance.
 *
 * Single-pass TypeScript AST scanner (`ts.createSourceFile`, no full typechecker)
 * enforcing 4 high-signal rules across `packages/<pkg>/src` and `packages/channels/<ch>/src`:
 *
 *   1. `CFG-UNREGISTERED-ENV`: `process.env.*`, `import.meta.env.VITE_*`, and
 *      parameter `env.*` / `args.env.*` (`ProcessEnv`) accesses whose key is not
 *      in `KNOWN_ENV_KEYS` (ratcheted per-file count in `arch/config-registry-baseline.json`).
 *   2. `CFG-TOPLEVEL-FROZEN-HOTKEY`: top-level (module-load time) reads of env keys
 *      registered as `tier === 'L1' | 'L2'` (zero-tolerance for new freezes;
 *      existing freezes ratcheted monotonically).
 *   3. `CFG-L0-SECRET-LEAK`: ZERO baseline exemption, hard fail-closed check on
 *      `configRegistry/specs.ts` & `admin/systemSettings.ts` ensuring no `L0`,
 *      `secret`, or `SENSITIVE_KEY_RE` key declares `settingKey`, `containerProjection`,
 *      or appears in `KEY_SCHEMAS`.
 *   4. `CFG-NEW-HARDCODED-MODEL`: hardcoded model ID literals outside allowlisted
 *      files (`platformDefaults.ts`, `engineModels.ts`, `staticKeyProviders.ts`,
 *      `collaboration.ts`, `actionPolicyEngine.ts`, `specs.ts`), ratcheted per-file.
 *
 * Usage:
 *   npx tsx scripts/check-config-registry.ts [--root <dir>] [--enforce]
 *     [--write-baseline] [--baseline <path>] [--json [<out.json>]] [--base <git-ref>]
 *
 * Exit codes:
 *   0 - pass (or report-only mode without --enforce)
 *   1 - governance violation in --enforce mode, or --write-baseline refused due to L0 secret leak
 *   2 - fail-closed usage / missing required file / invalid baseline error
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { checkGatewayCoverage, discoverPackagesProdFiles } from './lib/prodFileDiscovery.js'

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

const QUICK_ENV_PRECHECK_RE =
  /\bprocess\.env\b|\bimport\.meta\.env(?:\s*\.\s*VITE_|\s*\[|\s*[;,)}\n])|\benv\s*(?:\.[A-Z][A-Z0-9_]{2,}|\[\s*['"`][A-Z][A-Z0-9_]{2,})|\}\s*=\s*(?:[\w$.]+\.)?env\b/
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

function buildLineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

function lineAtOffset(starts: number[], pos: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (starts[mid]! <= pos) lo = mid + 1
    else hi = mid - 1
  }
  return lo + 1
}

function unwrapExpr(node: ts.Expression): ts.Expression {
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

function staticStringValue(node: ts.Expression | undefined): string | undefined {
  if (!node) return undefined
  const expr = unwrapExpr(node)
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text
  }
  return undefined
}

function getPropertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text
  }
  return undefined
}

function parseSensitiveKeyRe(root: string): RegExp {
  const contractsAbs = path.join(root, 'packages/protocol/src/configContracts.ts')
  if (!existsSync(contractsAbs)) return DEFAULT_SENSITIVE_KEY_RE
  const text = readFileSync(contractsAbs, 'utf8')
  const sf = ts.createSourceFile(contractsAbs, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS)
  let found: RegExp | null = null
  const visit = (node: ts.Node): void => {
    if (found) return
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'SENSITIVE_KEY_RE' &&
      node.initializer &&
      ts.isRegularExpressionLiteral(node.initializer)
    ) {
      const raw = node.initializer.text
      const lastSlash = raw.lastIndexOf('/')
      if (lastSlash > 0) {
        try {
          found = new RegExp(raw.slice(1, lastSlash), raw.slice(lastSlash + 1))
        } catch {
          found = DEFAULT_SENSITIVE_KEY_RE
        }
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found ?? DEFAULT_SENSITIVE_KEY_RE
}

function extractObjectSpecRecord(
  specFile: string,
  obj: ts.ObjectLiteralExpression,
  lineStarts: number[],
): ExtractedSpecRecord | null {
  const props = new Map<string, ts.Expression>()
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const k = getPropertyNameText(prop.name)
      if (k) props.set(k, prop.initializer)
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      props.set(prop.name.text, prop.name)
    }
  }
  const tier = staticStringValue(props.get('tier'))
  if (tier !== 'L0' && tier !== 'L1' && tier !== 'L2') return null
  const id = staticStringValue(props.get('id')) ?? '<dynamic>'
  const sensitivity = staticStringValue(props.get('sensitivity'))
  const envKey = staticStringValue(props.get('envKey'))
  const l0GateEnvKey = staticStringValue(props.get('l0GateEnvKey'))
  const settingKey = staticStringValue(props.get('settingKey'))
  const projInit = props.get('containerProjection')
  const hasContainerProjection = projInit !== undefined && unwrapExpr(projInit).kind !== ts.SyntaxKind.UndefinedKeyword
  let containerProjectionWireKey: string | undefined
  if (projInit && ts.isObjectLiteralExpression(unwrapExpr(projInit))) {
    const projObj = unwrapExpr(projInit) as ts.ObjectLiteralExpression
    for (const p of projObj.properties) {
      if (ts.isPropertyAssignment(p) && getPropertyNameText(p.name) === 'wireKey') {
        containerProjectionWireKey = staticStringValue(p.initializer)
      }
    }
  }
  return {
    file: specFile,
    id,
    tier,
    sensitivity,
    envKey,
    l0GateEnvKey,
    settingKey,
    hasContainerProjection,
    containerProjectionWireKey,
    line: lineAtOffset(lineStarts, obj.pos),
  }
}

function discoverSpecCatalogFiles(root: string, specsRel: string): string[] {
  const files = [specsRel]
  const shardsRelDir = 'packages/commercial/src/configRegistry/specs'
  const shardsAbsDir = path.join(root, shardsRelDir)
  if (existsSync(shardsAbsDir) && statSync(shardsAbsDir).isDirectory()) {
    const shardNames = readdirSync(shardsAbsDir)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
      .sort()
    for (const shard of shardNames) {
      files.push(`${shardsRelDir}/${shard}`)
    }
  }
  return files
}

export function extractSpecsFromRoot(root: string): ExtractedRegistryContext {
  const specsRel = 'packages/commercial/src/configRegistry/specs.ts'
  const specsAbs = path.join(root, specsRel)
  if (!existsSync(specsAbs)) {
    throw new Error(`missing required config registry spec catalog: ${specsRel}`)
  }

  const sensitiveKeyRe = parseSensitiveKeyRe(root)
  const specCatalogFiles = discoverSpecCatalogFiles(root, specsRel)

  const knownEnvKeys = new Set<string>()
  const hotkeyEnvKeys = new Set<string>()
  const extractedSpecs: ExtractedSpecRecord[] = []
  const specFindings: ConfigRegistryFinding[] = []

  const helperDefs = new Map<
    string,
    { tier: 'L0' | 'L1' | 'L2'; sensitivity?: string; hasProjection: boolean }
  >([
    ['l0SecretSpec', { tier: 'L0', sensitivity: 'secret', hasProjection: false }],
    ['l0AnchorSpec', { tier: 'L0', sensitivity: 'internal', hasProjection: false }],
    ['l1BoolSpec', { tier: 'L1', sensitivity: 'internal', hasProjection: false }],
    ['l1IntSpec', { tier: 'L1', sensitivity: 'internal', hasProjection: false }],
    ['l1NumberSpec', { tier: 'L1', sensitivity: 'internal', hasProjection: false }],
    ['l2FeatureSpec', { tier: 'L2', sensitivity: 'public', hasProjection: true }],
    ['l2RuntimeBoolSpec', { tier: 'L2', sensitivity: 'internal', hasProjection: true }],
    ['l2RuntimeIntSpec', { tier: 'L2', sensitivity: 'internal', hasProjection: true }],
  ])

  for (const currentSpecRel of specCatalogFiles) {
    const currentSpecAbs = path.join(root, currentSpecRel)
    const specsText = readFileSync(currentSpecAbs, 'utf8')
    const specsLineStarts = buildLineStarts(specsText)
    const specsSf = ts.createSourceFile(
      currentSpecRel,
      specsText,
      ts.ScriptTarget.Latest,
      false,
      ts.ScriptKind.TS,
    )

    const inspectSpecsNode = (node: ts.Node, insideFnDecl: boolean): void => {
      if (ts.isFunctionDeclaration(node)) {
        const fnName = node.name?.text
        if (fnName && (fnName === 'l0SecretSpec' || fnName === 'l0AnchorSpec') && node.body) {
          const inspectHelperBody = (n: ts.Node): void => {
            if (ts.isObjectLiteralExpression(n)) {
              for (const prop of n.properties) {
                const pname = ts.isPropertyAssignment(prop)
                  ? getPropertyNameText(prop.name)
                  : ts.isShorthandPropertyAssignment(prop)
                    ? prop.name.text
                    : undefined
                if (pname === 'settingKey' || pname === 'containerProjection') {
                  const initVal = ts.isPropertyAssignment(prop) ? unwrapExpr(prop.initializer) : undefined
                  if (!initVal || initVal.kind !== ts.SyntaxKind.UndefinedKeyword) {
                    specFindings.push({
                      ruleId: 'CFG-L0-SECRET-LEAK',
                      file: currentSpecRel,
                      line: lineAtOffset(specsLineStarts, prop.pos),
                      target: fnName,
                      detail: `L0 spec helper "${fnName}" must never assign "${pname}"`,
                    })
                  }
                }
              }
            }
            ts.forEachChild(n, inspectHelperBody)
          }
          inspectHelperBody(node.body)
        }
        if (node.body) ts.forEachChild(node.body, (c) => inspectSpecsNode(c, true))
        return
      }

      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'KNOWN_ENV_KEYS' &&
        node.initializer
      ) {
        const collectKnownStrings = (n: ts.Node): void => {
          if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
            if (ENV_KEY_NAME_RE.test(n.text)) knownEnvKeys.add(n.text)
          }
          ts.forEachChild(n, collectKnownStrings)
        }
        collectKnownStrings(node.initializer)
        // Legacy browser alias is L2
        if (knownEnvKeys.has('VITE_TASKBOARD_ENABLED')) {
          hotkeyEnvKeys.add('VITE_TASKBOARD_ENABLED')
        }
      }

      if (!insideFnDecl && ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const helper = helperDefs.get(node.expression.text)
        if (helper) {
          const fnName = node.expression.text
          const ln = lineAtOffset(specsLineStarts, node.pos)
          if (fnName === 'l0SecretSpec' || fnName === 'l0AnchorSpec') {
            const envKey = staticStringValue(node.arguments[0])
            if (envKey) {
              extractedSpecs.push({
                file: currentSpecRel,
                id: envKey,
                tier: 'L0',
                sensitivity: fnName === 'l0SecretSpec' ? 'secret' : 'internal',
                envKey,
                hasContainerProjection: false,
                line: ln,
              })
            }
          } else if (node.arguments[0] && ts.isObjectLiteralExpression(unwrapExpr(node.arguments[0]))) {
            const argObj = unwrapExpr(node.arguments[0]) as ts.ObjectLiteralExpression
            const props = new Map<string, ts.Expression>()
            for (const p of argObj.properties) {
              if (ts.isPropertyAssignment(p)) {
                const k = getPropertyNameText(p.name)
                if (k) props.set(k, p.initializer)
              }
            }
            const id = staticStringValue(props.get('id')) ?? '<dynamic>'
            const envKey = staticStringValue(props.get('envKey'))
            const l0GateEnvKey = staticStringValue(props.get('l0GateEnvKey'))
            const wireKey = staticStringValue(props.get('wireKey')) ?? envKey
            const explicitSettingKey = staticStringValue(props.get('settingKey'))
            extractedSpecs.push({
              file: currentSpecRel,
              id,
              tier: helper.tier,
              sensitivity: helper.sensitivity,
              envKey,
              l0GateEnvKey,
              settingKey: explicitSettingKey ?? id,
              hasContainerProjection: helper.hasProjection,
              containerProjectionWireKey: helper.hasProjection ? wireKey : undefined,
              line: ln,
            })
          }
          return
        }
      }

      if (!insideFnDecl && ts.isObjectLiteralExpression(node)) {
        const rec = extractObjectSpecRecord(currentSpecRel, node, specsLineStarts)
        if (rec) {
          extractedSpecs.push(rec)
          return
        }
      }

      ts.forEachChild(node, (c) => inspectSpecsNode(c, insideFnDecl))
    }

    inspectSpecsNode(specsSf, false)
  }

  const l0OrSecretIds = new Set<string>()
  const l0OrSecretEnvKeysLower = new Set<string>()

  for (const spec of extractedSpecs) {
    if (spec.envKey) knownEnvKeys.add(spec.envKey)
    if (spec.l0GateEnvKey) knownEnvKeys.add(spec.l0GateEnvKey)
    if ((spec.tier === 'L1' || spec.tier === 'L2') && spec.envKey) {
      hotkeyEnvKeys.add(spec.envKey)
    }

    const isSensitive =
      spec.sensitivity === 'secret' ||
      sensitiveKeyRe.test(spec.id) ||
      (spec.envKey !== undefined && sensitiveKeyRe.test(spec.envKey)) ||
      (spec.settingKey !== undefined && sensitiveKeyRe.test(spec.settingKey))

    if (spec.tier === 'L0' || isSensitive) {
      l0OrSecretIds.add(spec.id)
      if (spec.envKey) l0OrSecretEnvKeysLower.add(spec.envKey.toLowerCase())

      if (spec.settingKey !== undefined) {
        specFindings.push({
          ruleId: 'CFG-L0-SECRET-LEAK',
          file: spec.file,
          line: spec.line,
          target: spec.id,
          detail: `L0/secret spec "${spec.id}" declares forbidden settingKey="${spec.settingKey}"`,
        })
      }
      if (spec.hasContainerProjection) {
        specFindings.push({
          ruleId: 'CFG-L0-SECRET-LEAK',
          file: spec.file,
          line: spec.line,
          target: spec.id,
          detail: `L0/secret spec "${spec.id}" declares forbidden containerProjection`,
        })
      }
      if (isSensitive && spec.tier !== 'L0') {
        specFindings.push({
          ruleId: 'CFG-L0-SECRET-LEAK',
          file: spec.file,
          line: spec.line,
          target: spec.id,
          detail: `Sensitive spec "${spec.id}" must be tier "L0" (found tier="${spec.tier ?? 'unknown'}")`,
        })
      }
    }

    if (spec.containerProjectionWireKey && sensitiveKeyRe.test(spec.containerProjectionWireKey)) {
      specFindings.push({
        ruleId: 'CFG-L0-SECRET-LEAK',
        file: spec.file,
        line: spec.line,
        target: spec.containerProjectionWireKey,
        detail: `containerProjection wireKey "${spec.containerProjectionWireKey}" matches SENSITIVE_KEY_RE`,
      })
    }
  }

  // Also scan systemSettings.ts KEY_SCHEMAS if present
  const sysSettingsRel = 'packages/commercial/src/admin/systemSettings.ts'
  const sysSettingsAbs = path.join(root, sysSettingsRel)
  if (existsSync(sysSettingsAbs)) {
    const sysText = readFileSync(sysSettingsAbs, 'utf8')
    const sysLineStarts = buildLineStarts(sysText)
    const sysSf = ts.createSourceFile(
      sysSettingsRel,
      sysText,
      ts.ScriptTarget.Latest,
      false,
      ts.ScriptKind.TS,
    )
    const inspectSysSettings = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'KEY_SCHEMAS' &&
        node.initializer
      ) {
        const init = unwrapExpr(node.initializer)
        if (ts.isObjectLiteralExpression(init)) {
          for (const prop of init.properties) {
            if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue
            const keyName = getPropertyNameText(prop.name)
            if (!keyName) continue
            if (
              sensitiveKeyRe.test(keyName) ||
              l0OrSecretIds.has(keyName) ||
              l0OrSecretEnvKeysLower.has(keyName.toLowerCase())
            ) {
              specFindings.push({
                ruleId: 'CFG-L0-SECRET-LEAK',
                file: sysSettingsRel,
                line: lineAtOffset(sysLineStarts, prop.pos),
                target: keyName,
                detail: `systemSettings.ts KEY_SCHEMAS must never allowlist L0/secret key "${keyName}"`,
              })
            }
          }
        }
        return
      }
      ts.forEachChild(node, inspectSysSettings)
    }
    inspectSysSettings(sysSf)
  }

  return { knownEnvKeys, hotkeyEnvKeys, sensitiveKeyRe, specFindings }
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
): DirectProcessEnvHit[] {
  const normFile = relFile.replace(/\\/g, '/')
  if (isConfigEntrypointFile(normFile) || !/\bprocess\.env\b/.test(text)) {
    return []
  }
  const lineStarts = buildLineStarts(text)
  const sf = ts.createSourceFile(
    normFile,
    text,
    ts.ScriptTarget.Latest,
    false,
    normFile.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const hits: DirectProcessEnvHit[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isTypeNode(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isImportDeclaration(node) ||
      ts.isExportDeclaration(node)
    ) {
      return
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isProcessEnvExpr(node.initializer)
    ) {
      for (const el of node.name.elements) {
        const prop = el.propertyName
          ? getPropertyNameText(el.propertyName)
          : ts.isIdentifier(el.name)
            ? el.name.text
            : undefined
        if (prop && ENV_KEY_NAME_RE.test(prop)) {
          hits.push({ file: normFile, line: lineAtOffset(lineStarts, el.pos), target: prop })
        }
      }
      return
    }
    if (ts.isPropertyAccessExpression(node) && isProcessEnvExpr(node.expression)) {
      const key = node.name.text
      if (ENV_KEY_NAME_RE.test(key)) {
        hits.push({ file: normFile, line: lineAtOffset(lineStarts, node.pos), target: key })
      }
      return
    }
    if (ts.isElementAccessExpression(node) && isProcessEnvExpr(node.expression)) {
      const arg = staticStringValue(node.argumentExpression)
      if (arg && ENV_KEY_NAME_RE.test(arg)) {
        hits.push({ file: normFile, line: lineAtOffset(lineStarts, node.pos), target: arg })
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

export function scanFileConfigRegistry(
  relFile: string,
  text: string,
  ctx: Pick<ExtractedRegistryContext, 'knownEnvKeys' | 'hotkeyEnvKeys'>,
): ConfigRegistryFinding[] {
  const normFile = relFile.replace(/\\/g, '/')
  const hasEnvHint = QUICK_ENV_PRECHECK_RE.test(text)
  const checkModelLiterals =
    !isModelLiteralAllowlisted(normFile) && QUICK_MODEL_PRECHECK_RE.test(text)
  if (!hasEnvHint && !checkModelLiterals) return []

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

  const recordEnvRead = (
    envKey: string,
    pos: number,
    deferredDepth: number,
    isVite: boolean,
  ): void => {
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
    if (fn.parameters.length === 0 && parentScope.envObjects.size === 0 && parentScope.envHolders.size === 0) {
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
        if (name === 'env' || isEnvParamType(p.type)) {
          const s = ensureNext()
          s.envObjects.add(name)
          s.envHolders.delete(name)
        } else if (name === 'args' || isHolderTypeWithEnv(p.type, text)) {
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
          } else if (local && (prop === 'args' || isHolderTypeWithEnv(p.type, text))) {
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

  const visit = (node: ts.Node, scope: LexicalScope, deferredDepth: number): void => {
    // Skip TypeScript-only declarations/type nodes
    if (
      ts.isTypeNode(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node)
    ) {
      return
    }

    // Ignore module specifiers in import/export declarations
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      return
    }

    // Track local variable bindings (e.g. `const env = args.env` or `const { env } = args` or shadowing)
    if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name)) {
        const local = node.name.text
        if (node.initializer) {
          const init = unwrapExpr(node.initializer)
          if (isTrackedEnvObjectExpr(init, scope)) {
            scope.envObjects.add(local)
          } else if (ts.isIdentifier(init) && scope.envHolders.has(init.text)) {
            scope.envHolders.add(local)
          } else {
            scope.envObjects.delete(local)
            scope.envHolders.delete(local)
          }
        }
      } else if (ts.isObjectBindingPattern(node.name) && node.initializer) {
        const init = unwrapExpr(node.initializer)
        const fromProcessOrTrackedEnv = isTrackedEnvObjectExpr(init, scope)
        const fromImportMetaEnv = isImportMetaEnvExpr(init)
        const fromHolder = ts.isIdentifier(init) && scope.envHolders.has(init.text)

        for (const el of node.name.elements) {
          const prop = el.propertyName
            ? getPropertyNameText(el.propertyName)
            : ts.isIdentifier(el.name)
              ? el.name.text
              : undefined
          const local = ts.isIdentifier(el.name) ? el.name.text : undefined
          if ((fromProcessOrTrackedEnv || fromImportMetaEnv) && prop) {
            recordEnvRead(prop, el.pos, deferredDepth, fromImportMetaEnv)
          }
          if (local) {
            if (fromHolder && prop === 'env') {
              scope.envObjects.add(local)
            } else {
              scope.envObjects.delete(local)
              scope.envHolders.delete(local)
            }
          }
        }
      }
      if (node.initializer) visit(node.initializer, scope, deferredDepth)
      return
    }

    // Rule 1 & Rule 2: Property access (`process.env.KEY`, `import.meta.env.VITE_*`, `env.KEY`, `args.env.KEY`)
    if (ts.isPropertyAccessExpression(node)) {
      const key = node.name.text
      const target = node.expression
      if (isImportMetaEnvExpr(target)) {
        recordEnvRead(key, node.pos, deferredDepth, true)
        return
      }
      if (isTrackedEnvObjectExpr(target, scope)) {
        recordEnvRead(key, node.pos, deferredDepth, false)
        return
      }
    }

    // Rule 1 & Rule 2: Element access (`process.env['KEY']`, `import.meta.env['VITE_*']`, `env['KEY']`, `args.env['KEY']`)
    if (ts.isElementAccessExpression(node)) {
      const arg = staticStringValue(node.argumentExpression)
      if (arg !== undefined) {
        const target = node.expression
        if (isImportMetaEnvExpr(target)) {
          recordEnvRead(arg, node.pos, deferredDepth, true)
          return
        }
        if (isTrackedEnvObjectExpr(target, scope)) {
          recordEnvRead(arg, node.pos, deferredDepth, false)
          return
        }
      }
    }

    // Rule 4: Hardcoded model ID string literals
    if (
      checkModelLiterals &&
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ) {
      if (MODEL_ID_RE.test(node.text)) {
        findings.push({
          ruleId: 'CFG-NEW-HARDCODED-MODEL',
          file: normFile,
          line: getLine(node.pos),
          target: node.text,
          detail: `Hardcoded model ID literal "${node.text}" outside allowlisted model catalog/defaults files`,
        })
      }
      return
    }

    // Skip `require('...')` literal argument from Rule 4
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require' &&
      node.arguments.length === 1 &&
      (ts.isStringLiteral(node.arguments[0]!) ||
        ts.isNoSubstitutionTemplateLiteral(node.arguments[0]!))
    ) {
      return
    }

    // Function-like nodes: increment deferredDepth & introduce parameter env scope
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      const fnScope = collectFunctionScope(node, scope)
      for (const p of node.parameters) {
        if (p.initializer) visit(p.initializer, fnScope, deferredDepth + 1)
      }
      if (node.body) visit(node.body, fnScope, deferredDepth + 1)
      return
    }

    // Instance class property initializers run on instantiation, not module load;
    // static property initializers & static {} blocks remain at current deferredDepth.
    if (ts.isPropertyDeclaration(node)) {
      const isStatic = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) ?? false
      if (node.initializer) {
        visit(node.initializer, scope, isStatic ? deferredDepth : deferredDepth + 1)
      }
      return
    }

    // Block statement only needs a scope copy if a tracked env binding exists in outer scope
    if (ts.isBlock(node)) {
      const blockScope =
        hasEnvHint && (scope.envObjects.size > 0 || scope.envHolders.size > 0)
          ? cloneScope(scope)
          : scope
      ts.forEachChild(node, (child) => visit(child, blockScope, deferredDepth))
      return
    }

    ts.forEachChild(node, (child) => visit(child, scope, deferredDepth))
  }

  visit(sf, { envObjects: new Set(), envHolders: new Set() }, 0)
  return findings
}

export function buildConfigRegistryBaseline(
  findings: readonly ConfigRegistryFinding[],
  directProcessEnvNonEntrypoint?: number,
): ConfigRegistryBaseline {
  const entries: Record<string, number> = {}
  const byRule: Record<string, number> = {}
  let totalCount = 0

  for (const f of findings) {
    if (!RATCHETED_RULES.has(f.ruleId)) continue
    const key = `${f.file}|${f.ruleId}`
    entries[key] = (entries[key] ?? 0) + 1
    byRule[f.ruleId] = (byRule[f.ruleId] ?? 0) + 1
    totalCount++
  }

  const sortedEntries = Object.fromEntries(
    Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
  const sortedByRule = Object.fromEntries(
    Object.entries(byRule).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )

  return {
    schemaVersion: 1,
    summary: {
      totalEntries: Object.keys(sortedEntries).length,
      totalCount,
      byRule: sortedByRule,
      ...(directProcessEnvNonEntrypoint !== undefined
        ? { directProcessEnvNonEntrypoint }
        : {}),
    },
    entries: sortedEntries,
  }
}

export function parseConfigRegistryBaseline(raw: unknown): ConfigRegistryBaseline {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('config-registry baseline must be a JSON object')
  }
  const obj = raw as Partial<ConfigRegistryBaseline>
  if (obj.schemaVersion !== 1 || typeof obj.entries !== 'object' || obj.entries === null || Array.isArray(obj.entries)) {
    throw new Error('config-registry baseline requires schemaVersion=1 and entries map')
  }
  for (const [k, v] of Object.entries(obj.entries)) {
    const pipe = k.lastIndexOf('|')
    const ruleId = pipe >= 0 ? k.slice(pipe + 1) : ''
    if (pipe <= 0 || !RATCHETED_RULES.has(ruleId)) {
      throw new Error(`invalid baseline entry key "${k}" (must be "<file>|<ratcheted-ruleId>")`)
    }
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
      throw new Error(`invalid count for "${k}" in config-registry baseline`)
    }
  }
  const rawCeiling = obj.summary?.directProcessEnvNonEntrypoint
  if (
    rawCeiling !== undefined &&
    (typeof rawCeiling !== 'number' || !Number.isInteger(rawCeiling) || rawCeiling < 0)
  ) {
    throw new Error('invalid summary.directProcessEnvNonEntrypoint in config-registry baseline')
  }
  const totalCount = Object.values(obj.entries).reduce((acc, n) => acc + n, 0)
  return {
    schemaVersion: 1,
    summary: obj.summary ?? {
      totalEntries: Object.keys(obj.entries).length,
      totalCount,
      byRule: {},
    },
    entries: obj.entries,
  }
}

export function resolveDirectProcessEnvCeiling(baseline: ConfigRegistryBaseline): number {
  return (
    baseline.summary.directProcessEnvNonEntrypoint ??
    DEFAULT_DIRECT_PROCESS_ENV_NON_ENTRYPOINT_CEILING
  )
}

export function evaluateConfigRegistry(
  findings: readonly ConfigRegistryFinding[],
  baseline: ConfigRegistryBaseline,
  directProcessEnvHits?: readonly DirectProcessEnvHit[],
): ConfigRegistryViolation[] {
  const violations: ConfigRegistryViolation[] = []
  const currentCounts = new Map<string, { count: number; sample: ConfigRegistryFinding }>()

  for (const f of findings) {
    if (f.ruleId === 'CFG-L0-SECRET-LEAK') {
      violations.push({
        kind: 'l0-secret-leak',
        ruleId: f.ruleId,
        file: f.file,
        line: f.line,
        actualCount: 1,
        allowedCount: 0,
        detail: `${f.file}:${f.line} [${f.ruleId}] ${f.detail}`,
      })
      continue
    }
    const key = `${f.file}|${f.ruleId}`
    const prev = currentCounts.get(key)
    if (!prev) currentCounts.set(key, { count: 1, sample: f })
    else prev.count++
  }

  for (const [key, info] of [...currentCounts.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const allowed = baseline.entries[key] ?? 0
    if (info.count > allowed) {
      violations.push({
        kind: 'new-or-grown',
        ruleId: info.sample.ruleId,
        file: info.sample.file,
        line: info.sample.line,
        actualCount: info.count,
        allowedCount: allowed,
        detail: `${info.sample.file}:${info.sample.line} [${info.sample.ruleId}] count ${info.count} > baseline ${allowed}: ${info.sample.detail}`,
      })
    }
  }

  if (directProcessEnvHits !== undefined) {
    const allowedCeiling = resolveDirectProcessEnvCeiling(baseline)
    if (directProcessEnvHits.length > allowedCeiling) {
      const sample = directProcessEnvHits[directProcessEnvHits.length - 1]!
      violations.push({
        kind: 'direct-process-env-ceiling',
        ruleId: 'CFG-DIRECT-PROCESS-ENV-CEILING',
        file: sample.file,
        line: sample.line,
        actualCount: directProcessEnvHits.length,
        allowedCount: allowedCeiling,
        detail: `direct process.env.* count in non-entrypoint files (${directProcessEnvHits.length}) exceeds non-increasing ceiling (${allowedCeiling}); sample: ${sample.file}:${sample.line} process.env.${sample.target}`,
      })
    }
  }

  return violations
}

export function compareConfigRegistryBaselines(
  base: ConfigRegistryBaseline,
  head: ConfigRegistryBaseline,
): ConfigRegistryViolation[] {
  const violations: ConfigRegistryViolation[] = []
  for (const [key, headVal] of Object.entries(head.entries)) {
    const baseVal = base.entries[key]
    const pipe = key.lastIndexOf('|')
    const file = pipe >= 0 ? key.slice(0, pipe) : BASELINE_REL_PATH
    const ruleId = pipe >= 0 ? key.slice(pipe + 1) : 'UNKNOWN'
    if (baseVal === undefined ? headVal > 0 : headVal > baseVal) {
      violations.push({
        kind: 'baseline-raised',
        ruleId,
        file,
        actualCount: headVal,
        allowedCount: baseVal ?? 0,
        detail:
          baseVal === undefined
            ? `new entry "${key}" (${headVal}) added to ${BASELINE_REL_PATH}`
            : `baseline count for "${key}" raised (${baseVal} -> ${headVal})`,
      })
    }
  }
  const baseCeiling = resolveDirectProcessEnvCeiling(base)
  const headCeiling = resolveDirectProcessEnvCeiling(head)
  if (headCeiling > baseCeiling) {
    violations.push({
      kind: 'baseline-raised',
      ruleId: 'CFG-DIRECT-PROCESS-ENV-CEILING',
      file: BASELINE_REL_PATH,
      actualCount: headCeiling,
      allowedCount: baseCeiling,
      detail: `directProcessEnvNonEntrypoint ceiling raised (${baseCeiling} -> ${headCeiling})`,
    })
  }
  return violations
}

function readGitFile(root: string, ref: string, relPath: string): string | null {
  const r = spawnSync('git', ['-C', root, 'show', `${ref}:${relPath}`], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (r.status !== 0) {
    if (/does not exist in|exists on disk, but not in/.test(r.stderr)) return null
    throw new Error(`git show ${ref}:${relPath} failed: ${r.stderr.trim().split('\n')[0]}`)
  }
  return r.stdout
}

export function main(argv = process.argv.slice(2)): number {
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  let baselineRel = BASELINE_REL_PATH
  let writeBaseline = false
  let enforce = false
  let baseRef = ''
  let jsonOut: string | boolean = false

  const argErr = (msg: string): number => {
    console.error(`[config-registry] ${msg}`)
    return 2
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--root') {
      if (!argv[i + 1]) return argErr('--root requires a path')
      root = path.resolve(argv[++i]!)
    } else if (arg === '--baseline') {
      if (!argv[i + 1]) return argErr('--baseline requires a path')
      baselineRel = argv[++i]!
    } else if (arg === '--write-baseline') {
      writeBaseline = true
    } else if (arg === '--enforce') {
      enforce = true
    } else if (arg === '--base') {
      if (!argv[i + 1]) return argErr('--base requires a git ref')
      baseRef = argv[++i]!
    } else if (arg === '--json') {
      jsonOut = i + 1 < argv.length && !argv[i + 1]!.startsWith('--') ? argv[++i]! : true
    } else {
      return argErr(`unknown argument: ${arg}`)
    }
  }

  try {
    const t0 = Date.now()
    const baselineAbs = path.isAbsolute(baselineRel) ? baselineRel : path.join(root, baselineRel)
    const ctx = extractSpecsFromRoot(root)
    const prodFiles = discoverProductionFiles(root)

    if (enforce) {
      const coverageErr = checkGatewayCoverage(root, prodFiles)
      if (coverageErr) {
        console.error(`[GATE-ERROR] CONFIG-REGISTRY (coverage-zero): ${coverageErr}`)
        return 1
      }
    }

    const findings: ConfigRegistryFinding[] = [...ctx.specFindings]
    const directProcessEnvHits: DirectProcessEnvHit[] = []
    for (const rel of prodFiles) {
      const text = readFileSync(path.join(root, rel), 'utf8')
      findings.push(...scanFileConfigRegistry(rel, text, ctx))
      directProcessEnvHits.push(...countDirectProcessEnvInFile(rel, text))
    }

    const secretLeaks = findings.filter((f) => f.ruleId === 'CFG-L0-SECRET-LEAK')

    if (writeBaseline) {
      if (secretLeaks.length > 0) {
        console.error(
          `[config-registry] REFUSING --write-baseline: ${secretLeaks.length} CFG-L0-SECRET-LEAK violation(s) detected:`,
        )
        for (const s of secretLeaks) {
          console.error(`  ${s.file}:${s.line} [${s.ruleId}] ${s.detail}`)
        }
        return 1
      }
      const built = buildConfigRegistryBaseline(findings, directProcessEnvHits.length)
      mkdirSync(path.dirname(baselineAbs), { recursive: true })
      writeFileSync(baselineAbs, `${JSON.stringify(built, null, 2)}\n`)
      const ms = Date.now() - t0
      console.log(
        `[config-registry] wrote ${baselineRel}: files=${prodFiles.length} entries=${built.summary.totalEntries} total=${built.summary.totalCount} directProcessEnv=${directProcessEnvHits.length} byRule=${JSON.stringify(built.summary.byRule)} (${ms}ms)`,
      )
      return 0
    }

    if (!existsSync(baselineAbs)) {
      console.error(`[config-registry] FAIL-CLOSED: missing baseline ${baselineRel}`)
      return 2
    }

    const headBaseline = parseConfigRegistryBaseline(
      JSON.parse(readFileSync(baselineAbs, 'utf8')),
    )
    const violations: ConfigRegistryViolation[] = []

    if (baseRef) {
      execFileSync('git', ['-C', root, 'rev-parse', '--verify', `${baseRef}^{commit}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const baseText = readGitFile(root, baseRef, baselineRel)
      if (baseText !== null) {
        violations.push(
          ...compareConfigRegistryBaselines(
            parseConfigRegistryBaseline(JSON.parse(baseText)),
            headBaseline,
          ),
        )
      }
    }

    violations.push(...evaluateConfigRegistry(findings, headBaseline, directProcessEnvHits))
    const ms = Date.now() - t0

    const byRuleActual: Record<string, number> = {}
    for (const f of findings) {
      byRuleActual[f.ruleId] = (byRuleActual[f.ruleId] ?? 0) + 1
    }
    const directProcessEnvCeiling = resolveDirectProcessEnvCeiling(headBaseline)

    const report = {
      scannedFiles: prodFiles.length,
      durationMs: ms,
      knownEnvKeysCount: ctx.knownEnvKeys.size,
      hotkeyEnvKeysCount: ctx.hotkeyEnvKeys.size,
      directProcessEnvNonEntrypoint: directProcessEnvHits.length,
      directProcessEnvCeiling,
      byRule: byRuleActual,
      baselinedCount: headBaseline.summary.totalCount,
      violations,
    }

    if (typeof jsonOut === 'string') {
      mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true })
      writeFileSync(path.resolve(jsonOut), `${JSON.stringify(report, null, 2)}\n`)
    } else if (jsonOut === true) {
      console.log(JSON.stringify(report, null, 2))
      return enforce && violations.length > 0 ? 1 : 0
    }

    for (const v of violations) {
      console.error(
        `[GATE-ERROR] CONFIG-REGISTRY (${v.kind}) [${v.ruleId}] at ${v.file}${v.line ? `:${v.line}` : ''}\n  Violation : ${v.detail}`,
      )
    }

    console.log(
      `[config-registry] files=${prodFiles.length} knownEnv=${ctx.knownEnvKeys.size} hotEnv=${ctx.hotkeyEnvKeys.size} directProcessEnv=${directProcessEnvHits.length}/${directProcessEnvCeiling} findings=${JSON.stringify(byRuleActual)} baselined=${headBaseline.summary.totalCount} violations=${violations.length} (${ms}ms)`,
    )
    return enforce && violations.length > 0 ? 1 : 0
  } catch (err) {
    console.error(`[config-registry] FAIL-CLOSED: ${(err as Error).message}`)
    return 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)))
}
