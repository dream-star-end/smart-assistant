#!/usr/bin/env tsx
/**
 * Single-source generator for `platform-guide/references/operations-matrix.md`.
 *
 * Reads live `SystemOperation` definitions from `instantiateStaticSystemOperations()`,
 * derives exact compact parameter schemas directly from `zodToCompactInputSchema(op.schema)`,
 * and updates the `<!-- AUTO-GENERATED:BEGIN operations-matrix -->` block.
 *
 * Usage:
 *   npm run sync:system-capabilities
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { instantiateStaticSystemOperations } from '../packages/commercial/src/system-assistant/assemble.js'
import {
  type SystemOperation,
  zodToCompactInputSchema,
} from '../packages/commercial/src/system-assistant/operations.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
export const REPO_ROOT = path.resolve(__dirname, '..')

export const OPERATIONS_MATRIX_MD = path.resolve(
  REPO_ROOT,
  'packages/commercial/agent-sandbox/ccb-baseline/skills/platform-guide/references/operations-matrix.md',
)

export const MATRIX_BEGIN_MARKER = '<!-- AUTO-GENERATED:BEGIN operations-matrix -->'
export const MATRIX_END_MARKER = '<!-- AUTO-GENERATED:END operations-matrix -->'

interface JsonSchemaLike {
  type?: string | readonly string[]
  properties?: Record<string, JsonSchemaLike>
  required?: readonly string[]
  enum?: readonly unknown[]
  const?: unknown
  items?: JsonSchemaLike
  anyOf?: readonly JsonSchemaLike[]
  oneOf?: readonly JsonSchemaLike[]
  additionalProperties?: boolean | JsonSchemaLike
  nullable?: boolean
}

/**
 * Render a compact, human- & agent-readable parameter signature from `zodToCompactInputSchema`.
 * Eliminates hand-written parameter examples that drift from backend validation (e.g. `{patch:...}`).
 */
export function formatCompactSchemaSignature(
  node: JsonSchemaLike | Readonly<Record<string, unknown>> | undefined,
  depth = 0,
): string {
  if (!node || typeof node !== 'object') return '{}'
  const s = node as JsonSchemaLike
  if (depth > 3) return 'object'
  const nullSuffix = s.nullable ? '|null' : ''

  if (s.const !== undefined) return `${JSON.stringify(s.const)}${nullSuffix}`
  if (Array.isArray(s.enum) && s.enum.length > 0) {
    if (s.enum.length <= 5) {
      return `${s.enum.map((v) => JSON.stringify(v)).join('|')}${nullSuffix}`
    }
    return `enum(${s.enum.length})${nullSuffix}`
  }

  const union = s.anyOf ?? s.oneOf
  if (Array.isArray(union) && union.length > 0) {
    const parts = [...new Set(union.map((u) => formatCompactSchemaSignature(u, depth + 1)))]
    return `${parts.slice(0, 4).join('|')}${nullSuffix}`
  }

  if (Array.isArray(s.type)) {
    const nonNull = s.type.filter((t) => t !== 'null')
    const hasNull = s.type.includes('null')
    const base = nonNull.join('|') || 'unknown'
    return `${base}${hasNull || s.nullable ? '|null' : ''}`
  }

  if (s.type === 'object' || s.properties) {
    const props = s.properties ?? {}
    const keys = Object.keys(props)
    if (keys.length === 0) {
      if (s.additionalProperties && typeof s.additionalProperties === 'object') {
        return `Record<string, ${formatCompactSchemaSignature(s.additionalProperties, depth + 1)}>${nullSuffix}`
      }
      return `{}${nullSuffix}`
    }
    const reqSet = new Set(s.required ?? [])
    const entries = keys.map((key) => {
      const opt = reqSet.has(key) ? '' : '?'
      return `${key}${opt}: ${formatCompactSchemaSignature(props[key], depth + 1)}`
    })
    if (entries.length > 8 && depth === 0) {
      return `{ ${entries.slice(0, 6).join(', ')}, ... (+${entries.length - 6} fields) }${nullSuffix}`
    }
    return `{ ${entries.join(', ')} }${nullSuffix}`
  }

  if (s.type === 'array') {
    return `${formatCompactSchemaSignature(s.items, depth + 1)}[]${nullSuffix}`
  }

  if (typeof s.type === 'string') {
    return `${s.type}${nullSuffix}`
  }

  return `unknown${nullSuffix}`
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

export function collectLiveSystemOperations(): readonly SystemOperation[] {
  return [...instantiateStaticSystemOperations({ includeSelfhostPoolControls: true, wrapLegacyWrites: true })].sort(
    (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
}

function renderTableRows(ops: readonly SystemOperation[]): string[] {
  return ops.map((op) => {
    const roles = op.roles.join(', ')
    const tier = op.effect === 'read' ? 'read' : (op.riskTier ?? 'medium')
    const inputSig = formatCompactSchemaSignature(zodToCompactInputSchema(op.schema))
    return `| \`${op.id}\` | ${escapeMdCell(op.topic)} | \`${roles}\` | \`${tier}\` | \`${escapeMdCell(inputSig)}\` | ${escapeMdCell(op.title)} |`
  })
}

export function renderOperationsMatrixBlock(ops: readonly SystemOperation[]): string {
  const reads = ops.filter((op) => op.effect === 'read')
  const lowWrites = ops.filter((op) => op.effect === 'write' && op.riskTier === 'low')
  const mediumWrites = ops.filter(
    (op) => op.effect === 'write' && (op.riskTier === 'medium' || !op.riskTier),
  )
  const highWrites = ops.filter((op) => op.effect === 'write' && op.riskTier === 'high')

  const lines: string[] = [
    MATRIX_BEGIN_MARKER,
    `> 自动生成自真实 \`SystemOperationRegistry\`（运行 \`npm run sync:system-capabilities\` 刷新，严禁手改本区块）。当前总计 **${ops.length}** 项：只读 **${reads.length}** 项、低风险直通（\`low\`）**${lowWrites.length}** 项、中风险确认卡（\`medium\`）**${mediumWrites.length}** 项、高风险强确认（\`high\`）**${highWrites.length}** 项。`,
    '',
    `### 2.1 只读操作（\`read\`，共 ${reads.length} 项）`,
    '',
    '| `operationId` | 专题 | 角色 | 风险 | 精确入参（Zod 派生） | 说明 |',
    '|---|---|---|---|---|---|',
    ...renderTableRows(reads),
    '',
    `### 2.2 低风险直通写操作（\`riskTier: "low"\`，支持 \`apply\` 直通，共 ${lowWrites.length} 项）`,
    '',
    '> 注：`preferences.update` 仅在全部修改键属于 `theme` / `hotkeys` / `intelligent_ui` 时为 `low` 直通；包含其他偏好键或混合补丁时服务端动态升档为 `medium`（需走 `prepare` 确认卡）。',
    '',
    '| `operationId` | 专题 | 角色 | 风险 | 精确入参（Zod 派生） | 说明 |',
    '|---|---|---|---|---|---|',
    ...renderTableRows(lowWrites),
    '',
    `### 2.3 中风险确认卡写操作（\`riskTier: "medium"\`，仅 \`prepare\`，共 ${mediumWrites.length} 项）`,
    '',
    '| `operationId` | 专题 | 角色 | 风险 | 精确入参（Zod 派生） | 说明 |',
    '|---|---|---|---|---|---|',
    ...renderTableRows(mediumWrites),
    '',
    `### 2.4 高风险强确认写操作（\`riskTier: "high"\`，仅 \`prepare\`，共 ${highWrites.length} 项）`,
    '',
    '| `operationId` | 专题 | 角色 | 风险 | 精确入参（Zod 派生） | 说明 |',
    '|---|---|---|---|---|---|',
    ...renderTableRows(highWrites),
    MATRIX_END_MARKER,
  ]

  return lines.join('\n')
}

export function buildDefaultOperationsMatrixDocument(generatedBlock: string): string {
  return [
    '# `oc-system` 全量操作与风险分层速查',
    '',
    '> 运行时请以 `oc-system catalog`（或 MCP `system_proposal` `{"kind":"catalog"}`）返回的本人当前可用目录为准。`--request-id` / `idempotencyKey` 每次新提议使用唯一标识（如 UUID）；断流重试复用同一请求号，先用 `result` / `lookup-by-key` 查询状态。',
    '',
    '## 1. 调用模式（优先 MCP `system_proposal`，容器 CLI `oc-system` 同语义）',
    '',
    '```bash',
    '# 1) 查看本人可用操作目录（支持分页与过滤）',
    'oc-system catalog --limit 50',
    '',
    '# 2) 只读查询',
    'oc-system read <operationId> --args \'{"...":"..."}\'',
    '',
    '# 3) 低风险直通执行（catalog 标注 riskTier === "low" 时放行，无需确认卡）',
    'oc-system apply <operationId> --args \'{"...":"..."}\' --request-id <唯一ID>',
    '# 注意：对 medium / high 写操作调用 apply 会被服务端 fail-closed 拒绝（CONFIRMATION_REQUIRED），请改用 prepare。',
    '',
    '# 4) 中/高风险提议（冻结快照，绝不直接执行）',
    'oc-system prepare <operationId> --args \'{"...":"..."}\' --request-id <唯一ID>',
    '# 返回 {"proposal": {...}, "reference": {"type": "system_action", "proposalId": "<uuid>"}}',
    '# 回复中原样贴出 ```ui {"type":"system_action","proposalId":"<uuid>"} ``` 请用户确认。',
    '',
    '# 5) 查询本人提议/操作结果',
    'oc-system result <proposalId>',
    'oc-system result --request-id <原request-id>',
    '```',
    '',
    '---',
    '',
    '## 2. 权威操作矩阵（自动生成）',
    '',
    generatedBlock,
    '',
    '---',
    '',
    '## 3. 安全刻意不代办项（仅指引浏览器亲自操作）',
    '',
    '- **创建开发者 API Key**（明文仅创建瞬间展示一次，不可经 LLM 或回执账本存储）→ `设置 → 开发者 → 密钥与快速接入`',
    '- **含认证密钥/Token 的远程 MCP** → 整理带占位符的 `mcpServers` JSON，引导至 `更多工具 → 插件 → + 添加插件 → 粘贴 MCP 地址或配置`',
    '- **付款/充值/订阅/加量包、改密码、第三方 OAuth 绑定解绑、注销账号、上游凭证录入/模型改价/封禁用户等后台高危操作** → 给出对应安全界面路径，绝不索要凭据。',
    '',
  ].join('\n')
}

export function applyGeneratedMatrixBlock(
  existingContent: string | null,
  generatedBlock: string,
): string {
  if (!existingContent) {
    return buildDefaultOperationsMatrixDocument(generatedBlock)
  }
  const beginIdx = existingContent.indexOf(MATRIX_BEGIN_MARKER)
  const endIdx = existingContent.indexOf(MATRIX_END_MARKER)
  if (beginIdx >= 0 && endIdx > beginIdx) {
    const before = existingContent.slice(0, beginIdx)
    const after = existingContent.slice(endIdx + MATRIX_END_MARKER.length)
    return `${before}${generatedBlock}${after}`
  }
  return buildDefaultOperationsMatrixDocument(generatedBlock)
}

export function syncSystemCapabilities(outputPath = OPERATIONS_MATRIX_MD): {
  operationCount: number
  changed: boolean
  outputPath: string
} {
  const ops = collectLiveSystemOperations()
  const block = renderOperationsMatrixBlock(ops)
  const existing = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : null
  const next = applyGeneratedMatrixBlock(existing, block)
  const changed = existing !== next
  if (changed) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true })
    fs.writeFileSync(outputPath, next, 'utf8')
  }
  return { operationCount: ops.length, changed, outputPath }
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false
  const entry = fs.existsSync(process.argv[1])
    ? fs.realpathSync(process.argv[1])
    : path.resolve(process.argv[1])
  return import.meta.url === pathToFileURL(entry).href
}

if (isDirectEntry()) {
  const res = syncSystemCapabilities()
  console.log(
    `[sync-system-capabilities] ${res.changed ? 'updated' : 'up-to-date'} (${res.operationCount} operations) -> ${path.relative(REPO_ROOT, res.outputPath)}`,
  )
}
