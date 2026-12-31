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

import {
  AGENT_MODEL_AUTO,
  DEFAULT_CODEX_ENGINE_MODEL,
  isMarketplaceCategoryId,
} from '@openclaude/protocol'
import { marketplaceArtifactHash } from '@openclaude/storage'

import {
  VETTED_AGENT_TOOLSETS,
  canonicalizeAgentManifest,
  validateAgentManifest,
} from '../marketplace/agentManifest.js'
import {
  PLATFORM_ADMIN_AGENT_SLUGS,
  PLATFORM_GENERAL_AGENT_SLUGS,
  PLATFORM_SEED_AGENT_DEFS,
  PLATFORM_SEED_AGENT_MODEL_IDS,
  requiredPlatformSeedAgentModelIds,
} from '../marketplace/seedPlatformAgents.js'
import { scanSkillArtifact } from '../marketplace/skillScanner.js'

const PINNED: Record<string, string> = {
  'studio-director@1.0.6': '44b16123c80ab64487e9b08a51ea87159eb9c48afb15fddfd15546f816c10262',
  'studio-editor@1.0.2': '92c6f4dfb9ed861c900450392ed3efa95db593544589605b4b5212cf0116347e',
  'office-assistant@1.0.4': 'e27a8fd46b28cb6d4c368ab3340d86dc1384f8a668fa6392f17ef2a19a0759a6',
  'coding-assistant@1.0.7': '3e2a9f0f7a2ce83437f259c3ce2cc60960d2ff35cb19a4f7baa4d6fe9a196c77',
  'general-assistant@1.0.2': '0fd52ce670313fc6a05e830785d41a811385ad3740fc6713ad2a31efb697f32d',
  'security-architect@1.0.1': '4bd306acc715789c8f4577d549195eb17d14bc1c364ffa8ac4c2eb0c03071be6',
  'frontend-site-builder@1.0.0': 'e9d852979b71dc3728251bb162e5c51f8ea6b2e32f018c203550d167993fdb05',
  'product-manager@1.0.0': '4a20f441640b4e53b9739d0361696c2f09b58c3b15deda0a5f1b8313b268ae2d',
  'data-bi-analyst@1.0.1': '39807246c7212700306d24b0484c84162dd51bc6080bf771a0bf359e9a76f223',
  'business-research-analyst@1.0.1': 'b6fdd1608f6a15a7d8aeeeab1d10c977ee44961b28fb1c480e9dc1f1288a25da',
  'qa-automation-engineer@1.0.0': '1ddbcd35361cbc16d670b1a995325d259fbee79d2b80d0d9c28cf0e3b88163c6',
  'growth-marketing-expert@1.0.0': '0a7f3d6f086420919b0986f3801f270d32fb2eeee367585cccb49f843c27d623',
  'contract-compliance-reviewer@1.0.1': '19c8da7455bf443dff93692dcf5a891e9629a2d874bf0964e9aa8090016ad00b',
  'deep-writer-knowledge@1.0.0': '822d0f807f57af547cad5ff3a81a6c82b8408eea27d9098a3d9adc61260efb0f',
  'research-assistant@1.0.6': '68c4b1611ae8bd53c35f4975c443639bfda151fa45bbc2eaf8e140496015c163',
  'platform-admin-ops@1.0.0': '31dcb39d8360aa51f1f3d652fcc910e4ef9a81b90f0537dbdc23955f2927ca48',
}

const MATURE_PRESET_EXPERT_SLUGS = [
  'security-architect',
  'frontend-site-builder',
  'product-manager',
  'data-bi-analyst',
  'business-research-analyst',
  'qa-automation-engineer',
  'growth-marketing-expert',
  'contract-compliance-reviewer',
  'deep-writer-knowledge',
] as const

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
  assert.equal(def.body.version, '1.0.6')
  assert.equal(def.body.model, DEFAULT_CODEX_ENGINE_MODEL)
  assert.notEqual(def.body.model, 'deepseek-v4-flash')
  const persona = String(def.body.persona ?? '')
  for (const tool of ['oc-ocr', 'oc-diagram', 'oc-figcheck', 'oc-docx', 'oc-slides', 'oc-poster', 'oc-stylecheck', 'Science', 'ScienceBoard']) {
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

test('OCV5-1098: 9 mature preset experts use model=auto, valid taxonomy/toolsets, and pass manifest + static scanner', () => {
  const allowedModels = new Set(PLATFORM_SEED_AGENT_MODEL_IDS)
  for (const slug of MATURE_PRESET_EXPERT_SLUGS) {
    const def = PLATFORM_SEED_AGENT_DEFS.find((item) => item.slug === slug)
    assert.ok(def, `missing mature preset expert: ${slug}`)
    const expectedVersion =
      slug === 'security-architect' ||
      slug === 'data-bi-analyst' ||
      slug === 'business-research-analyst' ||
      slug === 'contract-compliance-reviewer'
        ? '1.0.1'
        : '1.0.0'
    assert.equal(def.body.version, expectedVersion, `${slug}: unexpected preset version`)
    assert.equal(def.body.model, AGENT_MODEL_AUTO, `${slug}: model must be auto`)
    assert.deepEqual(def.body.capabilities, [], `${slug}: capabilities must be empty`)
    assert.deepEqual(def.body.skillDeps, [], `${slug}: skillDeps must be empty`)
    assert.ok(isMarketplaceCategoryId(def.category), `${slug}: invalid category ${def.category}`)

    const validated = validateAgentManifest(def.body, {
      vettedToolsets: VETTED_AGENT_TOOLSETS,
      allowedModels,
    })
    assert.ok(
      validated.ok,
      `${slug}: validateAgentManifest failed: ${validated.ok ? '' : validated.errors.join('; ')}`,
    )

    const scan = scanSkillArtifact({
      name: validated.manifest.name,
      description: validated.manifest.description,
      tags: validated.manifest.tags,
      body: validated.manifest.persona,
    })
    assert.equal(scan.blocked, false, `${slug}: scanner blocked: ${JSON.stringify(scan.flags)}`)
    assert.deepEqual(scan.flags, [], `${slug}: expected zero scanner risk flags`)
  }
})

test('platform-admin-ops@1.0.0 is role-isolated from general presets and passes manifest + static scanner with zero risk flags', () => {
  assert.deepEqual(PLATFORM_ADMIN_AGENT_SLUGS, ['platform-admin-ops'])
  assert.equal(PLATFORM_GENERAL_AGENT_SLUGS.includes('platform-admin-ops'), false)

  const def = PLATFORM_SEED_AGENT_DEFS.find((item) => item.slug === 'platform-admin-ops')
  assert.ok(def, 'missing platform-admin-ops in PLATFORM_SEED_AGENT_DEFS')
  assert.equal(def.category, 'daily-tools')
  assert.ok(isMarketplaceCategoryId(def.category))
  assert.equal(def.body.version, '1.0.0')
  assert.equal(def.body.model, AGENT_MODEL_AUTO)
  assert.deepEqual(def.body.toolsets, ['core'])
  assert.equal(def.body.avatarEmoji, '🛠️')

  const validated = validateAgentManifest(def.body, {
    vettedToolsets: VETTED_AGENT_TOOLSETS,
    allowedModels: new Set(PLATFORM_SEED_AGENT_MODEL_IDS),
  })
  assert.ok(validated.ok, validated.ok ? '' : validated.errors.join('; '))

  const scan = scanSkillArtifact({
    name: validated.manifest.name,
    description: validated.manifest.description,
    tags: validated.manifest.tags,
    body: validated.manifest.persona,
  })
  assert.equal(scan.blocked, false, `scanner blocked platform-admin-ops: ${JSON.stringify(scan.flags)}`)
  assert.deepEqual(scan.flags, [], 'platform-admin-ops must produce zero scanner risk flags')
})

const STUDIO_PERSONA_MAX_CHARS = 2_048

test('OCV5-1601/OCV5-1604: studio-director@1.0.6 stays within the studio persona budget, enforces Omni-primary quality-first workflow, audio/compose defaults & native video review, and passes static scanner with zero risk flags', () => {
  const def = PLATFORM_SEED_AGENT_DEFS.find((item) => item.slug === 'studio-director')
  assert.ok(def, 'missing studio-director in PLATFORM_SEED_AGENT_DEFS')
  assert.equal(def.body.version, '1.0.6')
  assert.match(String(def.body.persona), /oc-studio review-copy/)

  const validated = validateAgentManifest(def.body, {
    vettedToolsets: VETTED_AGENT_TOOLSETS,
    allowedModels: new Set(PLATFORM_SEED_AGENT_MODEL_IDS),
  })
  assert.ok(validated.ok, validated.ok ? '' : validated.errors.join('; '))
  assert.ok(
    validated.manifest.persona.length <= STUDIO_PERSONA_MAX_CHARS,
    `studio-director persona must stay <= ${STUDIO_PERSONA_MAX_CHARS} chars, got ${validated.manifest.persona.length}`,
  )
  for (const token of [
    'oc-studio status --json',
    'skill_view("media-studio", subfile="references/...")',
    'omni-1.2-flash',
    'veo-lite',
    'proc_stt',
    'ducking',
    'transition:"auto"',
    'image_ref',
    'compare_select',
    'dirty',
    'export',
    '不设积分消耗与预算限制',
    '按效果选最优模型',
  ]) {
    assert.ok(validated.manifest.persona.includes(token), `studio-director persona missing ${token}`)
  }
  assert.doesNotMatch(
    validated.manifest.persona,
    /先估预算|估积分|预算\/素材|0\s*积分|暗换付费接口/,
    'studio-director persona must not impose abolished credit/budget restrictions',
  )

  const scan = scanSkillArtifact({
    name: validated.manifest.name,
    description: validated.manifest.description,
    tags: validated.manifest.tags,
    body: validated.manifest.persona,
  })
  assert.equal(scan.blocked, false, `scanner blocked studio-director: ${JSON.stringify(scan.flags)}`)
  assert.deepEqual(scan.flags, [], 'studio-director must produce zero scanner risk flags')
})

test('OCV5-1606: studio-editor@1.0.2 stays within the studio persona budget, guides analyze/timeline/HyperFrames motion/native video+frame QA workflow, and passes static scanner with zero risk flags', () => {
  assert.equal(PLATFORM_GENERAL_AGENT_SLUGS.includes('studio-editor'), true)
  const def = PLATFORM_SEED_AGENT_DEFS.find((item) => item.slug === 'studio-editor')
  assert.ok(def, 'missing studio-editor in PLATFORM_SEED_AGENT_DEFS')
  assert.equal(def.category, 'daily-tools')
  assert.ok(isMarketplaceCategoryId(def.category))
  assert.equal(def.body.version, '1.0.2')
  assert.match(String(def.body.persona), /oc-studio review-copy/)
  assert.equal(def.body.model, DEFAULT_CODEX_ENGINE_MODEL)
  assert.deepEqual(def.body.toolsets, ['core', 'web_context'])
  assert.deepEqual(def.body.capabilities, [])
  assert.deepEqual(def.body.skillDeps, [])
  assert.equal(def.body.avatarEmoji, '✂️')

  const validated = validateAgentManifest(def.body, {
    vettedToolsets: VETTED_AGENT_TOOLSETS,
    allowedModels: new Set(PLATFORM_SEED_AGENT_MODEL_IDS),
  })
  assert.ok(validated.ok, validated.ok ? '' : validated.errors.join('; '))
  assert.ok(
    validated.manifest.persona.length <= STUDIO_PERSONA_MAX_CHARS,
    `studio-editor persona must stay <= ${STUDIO_PERSONA_MAX_CHARS} chars, got ${validated.manifest.persona.length}`,
  )
  for (const token of [
    'studio-director',
    'oc-studio status --json',
    'oc-studio inspect',
    'oc-studio analyze',
    'oc-studio timeline get/set',
    'workflowTimeline',
    'inSec',
    'outSec',
    'J/L-cut',
    'keepVideoAudio',
    'oc-studio motion',
    'HyperFrames',
    'AGPL',
    'Remotion',
    'oc-studio upload',
    'skill_view("media-studio-editing", subfile="references/...")',
    'oc-studio extract-frame',
    '/home/agent/.openclaude/generated/',
  ]) {
    assert.ok(validated.manifest.persona.includes(token), `studio-editor persona missing ${token}`)
  }

  const scan = scanSkillArtifact({
    name: validated.manifest.name,
    description: validated.manifest.description,
    tags: validated.manifest.tags,
    body: validated.manifest.persona,
  })
  assert.equal(scan.blocked, false, `scanner blocked studio-editor: ${JSON.stringify(scan.flags)}`)
  assert.deepEqual(scan.flags, [], 'studio-editor must produce zero scanner risk flags')
})
