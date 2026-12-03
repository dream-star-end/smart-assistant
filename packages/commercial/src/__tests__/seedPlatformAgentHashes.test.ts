/**
 * 平台 seed agent 的 artifact hash 按 slug@version 钉住(OCV5-376)。
 *
 * approvePlatformVersion 只批准与代码定义 hash 一致的 (slug, version)。改了 body 却没 bump
 * version 时,库里已存在的同版本 hash 对不上,启动 seed 每次都拒批,listing 停在旧内容上
 * (general-assistant@1.0.0 就这样把 GLM-5.3 锁了近两个月)。这里在单测阶段就把它拦下:
 *   - 改 body 不 bump → 同一个 slug@version 的 hash 变了 → 红,提示 bump version;
 *   - bump 了 → 新的 slug@version 不在表里 → 红,提示把新 hash 写进表(旧行删掉)。
 * hash 流水线与 seedAgentDefs 相同:validateAgentManifest → canonicalizeAgentManifest →
 * marketplaceArtifactHash。表里的值与个人版库中已批准版本的 artifact_hash 逐一核对过。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_CODEX_ENGINE_MODEL } from '@openclaude/protocol'
import { marketplaceArtifactHash } from '@openclaude/storage'

import {
  VETTED_AGENT_TOOLSETS,
  canonicalizeAgentManifest,
  validateAgentManifest,
} from '../marketplace/agentManifest.js'
import {
  PLATFORM_SEED_AGENT_DEFS,
  PLATFORM_SEED_AGENT_MODEL_IDS,
  requiredPlatformSeedAgentModelIds,
} from '../marketplace/seedPlatformAgents.js'
import { scanSkillArtifact } from '../marketplace/skillScanner.js'

const PINNED: Record<string, string> = {
  'office-assistant@1.0.4': '751e69f2727a7c0111da562b041eed2a5d80723b77c1a7d0b3a59c85290be12a',
  'coding-assistant@1.0.5': 'c327ca5291da19a59293dd0fbbc6100603fe511c0be556dabb85c295d2a9c5c7',
  'general-assistant@1.0.1': '396cc0515cae85f424992c650625c3dfdf1eec856e24e6888499643a94269c3b',
  'research-assistant@1.0.3': '5871a75c342d5e6e8831b2a6abcae9fca864e5b9e4774fb1be85ff05b8ccc61a',
}

function currentHashes(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const def of PLATFORM_SEED_AGENT_DEFS) {
    const result = validateAgentManifest(def.body, {
      vettedToolsets: VETTED_AGENT_TOOLSETS,
      allowedModels: new Set(PLATFORM_SEED_AGENT_MODEL_IDS),
    })
    assert.ok(result.ok, `${def.slug}: invalid manifest ${result.ok ? '' : result.errors.join('; ')}`)
    out[`${def.slug}@${result.manifest.version}`] = marketplaceArtifactHash(
      canonicalizeAgentManifest(result.manifest),
    )
  }
  return out
}

test('INC-20261011-GENERAL-ASSISTANT-STALE-MODEL: every platform seed agent keeps the artifact hash pinned for its slug@version', () => {
  const current = currentHashes()
  for (const [key, hash] of Object.entries(current)) {
    const pinned = PINNED[key]
    assert.ok(
      pinned !== undefined,
      `${key} is new: add it to PINNED with hash ${hash} and remove the previous version of that slug`,
    )
    assert.equal(
      hash,
      pinned,
      `${key}: the manifest changed but the version did not. Bump the version in seedPlatformAgents.ts; the seed refuses to approve a different artifact under an existing version`,
    )
  }
  assert.deepEqual(Object.keys(PINNED).sort(), Object.keys(current).sort(), 'PINNED lists exactly the current seed versions')
})

test('INC-20261011-GENERAL-ASSISTANT-STALE-MODEL: general-assistant does not pin a model (auto follows the user)', () => {
  const def = PLATFORM_SEED_AGENT_DEFS.find((item) => item.slug === 'general-assistant')
  assert.equal(def?.body.model, 'auto')
})

test('OCV5-865: research-assistant binds flagship model, documents full research toolchain, and passes static scanner', () => {
  const def = PLATFORM_SEED_AGENT_DEFS.find((item) => item.slug === 'research-assistant')
  assert.ok(def)
  assert.equal(def.body.version, '1.0.3')
  assert.equal(def.body.model, DEFAULT_CODEX_ENGINE_MODEL)
  assert.notEqual(def.body.model, 'deepseek-v4-flash')
  const persona = String(def.body.persona ?? '')
  for (const tool of ['oc-ocr', 'oc-diagram', 'oc-figcheck', 'oc-docx', 'oc-slides', 'oc-poster', 'oc-stylecheck']) {
    assert.ok(persona.includes(tool), `research-assistant persona must guide ${tool}`)
  }
  const scan = scanSkillArtifact({
    name: String(def.body.name),
    description: String(def.body.description),
    tags: def.body.tags as string[],
    body: persona,
  })
  assert.equal(scan.blocked, false, `scanner blocked research-assistant: ${JSON.stringify(scan.flags)}`)
})

test('OCV5-954: office-assistant binds deepseek-v4-flash and platform seed models no longer depend on grok-build', () => {
  const def = PLATFORM_SEED_AGENT_DEFS.find((item) => item.slug === 'office-assistant')
  assert.ok(def)
  assert.equal(def.body.version, '1.0.4')
  assert.equal(def.body.model, 'deepseek-v4-flash')
  assert.ok(!PLATFORM_SEED_AGENT_MODEL_IDS.includes('grok-build'))
  assert.ok(!requiredPlatformSeedAgentModelIds().includes('grok-build'))
})
