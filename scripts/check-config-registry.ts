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
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { checkGatewayCoverage } from './lib/prodFileDiscovery.js'
import {
  BASELINE_REL_PATH,
  DEFAULT_DIRECT_PROCESS_ENV_NON_ENTRYPOINT_CEILING,
  DEFAULT_SENSITIVE_KEY_RE,
  ENV_KEY_NAME_RE,
  MODEL_ID_RE,
  MODEL_LITERAL_ALLOWLIST_PATHS,
  RATCHETED_RULES,
  VITE_ENV_KEY_NAME_RE,
  buildLineStarts,
  countDirectProcessEnvInFile,
  discoverProductionFiles,
  getPropertyNameText,
  isConfigEntrypointFile,
  isModelLiteralAllowlisted,
  isProductionConfigSource,
  lineAtOffset,
  scanFileConfigRegistry,
  scanFileConfigRegistryWithDirectEnv,
  scanFilesBatch,
  staticStringValue,
  unwrapExpr,
  type ConfigRegistryBaseline,
  type ConfigRegistryFinding,
  type ConfigRegistryRuleId,
  type ConfigRegistryScanOptions,
  type ConfigRegistryViolation,
  type DirectProcessEnvHit,
  type ExtractedRegistryContext,
  type ExtractedSpecRecord,
} from './lib/configRegistryScanHelpers.js'

export {
  BASELINE_REL_PATH,
  DEFAULT_DIRECT_PROCESS_ENV_NON_ENTRYPOINT_CEILING,
  DEFAULT_SENSITIVE_KEY_RE,
  ENV_KEY_NAME_RE,
  MODEL_ID_RE,
  MODEL_LITERAL_ALLOWLIST_PATHS,
  RATCHETED_RULES,
  VITE_ENV_KEY_NAME_RE,
  countDirectProcessEnvInFile,
  discoverProductionFiles,
  isConfigEntrypointFile,
  isModelLiteralAllowlisted,
  isProductionConfigSource,
  scanFileConfigRegistry,
  scanFileConfigRegistryWithDirectEnv,
  scanFilesBatch,
  type ConfigRegistryBaseline,
  type ConfigRegistryFinding,
  type ConfigRegistryRuleId,
  type ConfigRegistryScanOptions,
  type ConfigRegistryViolation,
  type DirectProcessEnvHit,
  type ExtractedRegistryContext,
  type ExtractedSpecRecord,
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

interface ConfigCliOptions {
  root: string; baselineRel: string; writeBaseline: boolean; enforce: boolean
  baseRef: string; jsonOut: string | boolean; prefilter: boolean
}

function parseConfigCliArgs(argv: readonly string[]): ConfigCliOptions | number {
  const o: ConfigCliOptions = {
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    baselineRel: BASELINE_REL_PATH, writeBaseline: false, enforce: false, baseRef: '', jsonOut: false, prefilter: true,
  }
  const argErr = (msg: string): number => { console.error(`[config-registry] ${msg}`); return 2 }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--root') { if (!argv[i + 1]) return argErr('--root requires a path'); o.root = path.resolve(argv[++i]!) }
    else if (arg === '--baseline') { if (!argv[i + 1]) return argErr('--baseline requires a path'); o.baselineRel = argv[++i]! }
    else if (arg === '--write-baseline') o.writeBaseline = true
    else if (arg === '--enforce') o.enforce = true
    else if (arg === '--no-prefilter') o.prefilter = false
    else if (arg === '--base') { if (!argv[i + 1]) return argErr('--base requires a git ref'); o.baseRef = argv[++i]! }
    else if (arg === '--json') o.jsonOut = i + 1 < argv.length && !argv[i + 1]!.startsWith('--') ? argv[++i]! : true
    else return argErr(`unknown argument: ${arg}`)
  }
  return o
}

function finalizeConfigRun(
  o: ConfigCliOptions, t0: number, ctx: ExtractedRegistryContext, prodFiles: readonly string[],
  findings: ConfigRegistryFinding[], directProcessEnvHits: DirectProcessEnvHit[],
): number {
  const baselineAbs = path.isAbsolute(o.baselineRel) ? o.baselineRel : path.join(o.root, o.baselineRel)
  const secretLeaks = findings.filter((f) => f.ruleId === 'CFG-L0-SECRET-LEAK')
  if (o.writeBaseline) {
    if (secretLeaks.length > 0) {
      console.error(`[config-registry] REFUSING --write-baseline: ${secretLeaks.length} CFG-L0-SECRET-LEAK violation(s) detected:`)
      for (const s of secretLeaks) console.error(`  ${s.file}:${s.line} [${s.ruleId}] ${s.detail}`)
      return 1
    }
    const built = buildConfigRegistryBaseline(findings, directProcessEnvHits.length)
    mkdirSync(path.dirname(baselineAbs), { recursive: true })
    writeFileSync(baselineAbs, `${JSON.stringify(built, null, 2)}\n`)
    console.log(`[config-registry] wrote ${o.baselineRel}: files=${prodFiles.length} entries=${built.summary.totalEntries} total=${built.summary.totalCount} directProcessEnv=${directProcessEnvHits.length} byRule=${JSON.stringify(built.summary.byRule)} (${Date.now() - t0}ms)`)
    return 0
  }
  if (!existsSync(baselineAbs)) { console.error(`[config-registry] FAIL-CLOSED: missing baseline ${o.baselineRel}`); return 2 }
  const headBaseline = parseConfigRegistryBaseline(JSON.parse(readFileSync(baselineAbs, 'utf8')))
  const violations: ConfigRegistryViolation[] = []
  if (o.baseRef) {
    execFileSync('git', ['-C', o.root, 'rev-parse', '--verify', `${o.baseRef}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const baseText = readGitFile(o.root, o.baseRef, o.baselineRel)
    if (baseText !== null) violations.push(...compareConfigRegistryBaselines(parseConfigRegistryBaseline(JSON.parse(baseText)), headBaseline))
  }
  violations.push(...evaluateConfigRegistry(findings, headBaseline, directProcessEnvHits))
  const ms = Date.now() - t0
  const byRuleActual: Record<string, number> = {}
  for (const f of findings) byRuleActual[f.ruleId] = (byRuleActual[f.ruleId] ?? 0) + 1
  const directProcessEnvCeiling = resolveDirectProcessEnvCeiling(headBaseline)
  const report = {
    scannedFiles: prodFiles.length, durationMs: ms, knownEnvKeysCount: ctx.knownEnvKeys.size,
    hotkeyEnvKeysCount: ctx.hotkeyEnvKeys.size, directProcessEnvNonEntrypoint: directProcessEnvHits.length,
    directProcessEnvCeiling, byRule: byRuleActual, baselinedCount: headBaseline.summary.totalCount, violations,
  }
  if (typeof o.jsonOut === 'string') { mkdirSync(path.dirname(path.resolve(o.jsonOut)), { recursive: true }); writeFileSync(path.resolve(o.jsonOut), `${JSON.stringify(report, null, 2)}\n`) }
  else if (o.jsonOut === true) { console.log(JSON.stringify(report, null, 2)); return o.enforce && violations.length > 0 ? 1 : 0 }
  for (const v of violations) console.error(`[GATE-ERROR] CONFIG-REGISTRY (${v.kind}) [${v.ruleId}] at ${v.file}${v.line ? `:${v.line}` : ''}\n  Violation : ${v.detail}`)
  console.log(`[config-registry] files=${prodFiles.length} knownEnv=${ctx.knownEnvKeys.size} hotEnv=${ctx.hotkeyEnvKeys.size} directProcessEnv=${directProcessEnvHits.length}/${directProcessEnvCeiling} findings=${JSON.stringify(byRuleActual)} baselined=${headBaseline.summary.totalCount} violations=${violations.length} (${ms}ms)`)
  return o.enforce && violations.length > 0 ? 1 : 0
}

async function scanConfigParallel(
  root: string, prodFiles: readonly string[], ctx: Pick<ExtractedRegistryContext, 'knownEnvKeys' | 'hotkeyEnvKeys'>, options: ConfigRegistryScanOptions,
): Promise<{ findings: ConfigRegistryFinding[]; directProcessEnvHits: DirectProcessEnvHit[] }> {
  const { Worker } = await import('node:worker_threads')
  const esbuild = (await import('esbuild')).default
  const selfPath = fileURLToPath(import.meta.url)
  const out = esbuild.buildSync({ entryPoints: [selfPath], bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external', define: { 'import.meta.url': JSON.stringify(import.meta.url) } })
  const code = out.outputFiles[0]!.text.replace(/^#![^\n]*\n/, '')
  const workers = Math.min(2, Math.max(1, os.availableParallelism?.() ?? 2), prodFiles.length)
  const buckets: string[][] = Array.from({ length: workers }, () => [])
  const fileRank = new Map<string, number>()
  for (let i = 0; i < prodFiles.length; i++) { const rel = prodFiles[i]!; fileRank.set(rel.replace(/\\/g, '/'), i); buckets[i % workers]!.push(rel) }
  const bootstrap = "const { parentPort, workerData } = require('node:worker_threads'); const { createRequire } = require('node:module'); const m = { exports: {} }; new Function('exports', 'require', 'module', '__filename', '__dirname', workerData.code)(m.exports, createRequire(workerData.selfPath), m, workerData.selfPath, workerData.selfDir); parentPort.postMessage(m.exports.scanFilesBatch(workerData.root, workerData.files, workerData.ctx, workerData.options));"
  const batches = await Promise.all(buckets.map((files) => files.length === 0
    ? Promise.resolve({ findings: [] as ConfigRegistryFinding[], directProcessEnvHits: [] as DirectProcessEnvHit[] })
    : new Promise<{ findings: ConfigRegistryFinding[]; directProcessEnvHits: DirectProcessEnvHit[] }>((res, rej) => {
        const w = new Worker(bootstrap, { eval: true, workerData: { code, selfPath, selfDir: path.dirname(selfPath), root, files, ctx, options } }); w.once('message', res); w.once('error', rej)
      })))
  const byFile = <T extends { file: string; line: number }>(a: T, b: T) => (fileRank.get(a.file) ?? 0) - (fileRank.get(b.file) ?? 0) || a.line - b.line
  return { findings: batches.flatMap((b) => b.findings).sort(byFile), directProcessEnvHits: batches.flatMap((b) => b.directProcessEnvHits).sort(byFile) }
}

export function main(argv = process.argv.slice(2)): number {
  const o = parseConfigCliArgs(argv); if (typeof o === 'number') return o
  try {
    const t0 = Date.now(); const ctx = extractSpecsFromRoot(o.root); const prodFiles = discoverProductionFiles(o.root)
    if (o.enforce) { const err = checkGatewayCoverage(o.root, prodFiles); if (err) { console.error(`[GATE-ERROR] CONFIG-REGISTRY (coverage-zero): ${err}`); return 1 } }
    const scanned = scanFilesBatch(o.root, prodFiles, ctx, { prefilter: o.prefilter })
    return finalizeConfigRun(o, t0, ctx, prodFiles, [...ctx.specFindings, ...scanned.findings], scanned.directProcessEnvHits)
  } catch (err) { console.error(`[config-registry] FAIL-CLOSED: ${(err as Error).message}`); return 2 }
}

export async function mainAsync(argv = process.argv.slice(2)): Promise<number> {
  const o = parseConfigCliArgs(argv); if (typeof o === 'number') return o
  try {
    const t0 = Date.now(); const ctx = extractSpecsFromRoot(o.root); const prodFiles = discoverProductionFiles(o.root)
    if (o.enforce) { const err = checkGatewayCoverage(o.root, prodFiles); if (err) { console.error(`[GATE-ERROR] CONFIG-REGISTRY (coverage-zero): ${err}`); return 1 } }
    const workerCtx = { knownEnvKeys: ctx.knownEnvKeys, hotkeyEnvKeys: ctx.hotkeyEnvKeys }
    const scanned = prodFiles.length >= 200 && process.env.OC_CONFIG_SINGLE_THREAD !== '1'
      ? await scanConfigParallel(o.root, prodFiles, workerCtx, { prefilter: o.prefilter })
      : scanFilesBatch(o.root, prodFiles, workerCtx, { prefilter: o.prefilter })
    return finalizeConfigRun(o, t0, ctx, prodFiles, [...ctx.specFindings, ...scanned.findings], scanned.directProcessEnvHits)
  } catch (err) { console.error(`[config-registry] FAIL-CLOSED: ${(err as Error).message}`); return 2 }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  mainAsync(process.argv.slice(2)).then((code) => process.exit(code))
}
