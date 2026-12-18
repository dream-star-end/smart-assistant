import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  ACTIVE_CODEX_ENGINE_MODEL_IDS,
  ACTIVE_CURSOR_ENGINE_MODEL_IDS,
  ANTIGRAVITY_ENGINE_MODELS,
  ANTIGRAVITY_ENGINE_MODEL_IDS,
  CODEX_ASTRA_400K_ID,
  CODEX_CONTEXT_TIER_CAPABILITY,
  CODEX_ENGINE_MODELS,
  CODEX_ENGINE_MODEL_IDS,
  COLLAPSED_CONTEXT_FAMILY_GROUP_LABEL,
  CONTEXT_TIER_FAMILIES,
  CURSOR_CONTEXT_TIERS,
  CURSOR_CONTEXT_TIER_FAMILIES,
  CURSOR_CONTEXT_TIER_WINDOW,
  CLASSIFIER_SIDE_QUERY_MAX_TOKENS,
  CURSOR_EFFORT_FAMILIES,
  CURSOR_ENGINE_ID_PREFIX,
  CURSOR_ENGINE_MODELS,
  CURSOR_ENGINE_MODEL_IDS,
  RETIRED_CODEX_ENGINE_MODEL_IDS,
  RETIRED_CURSOR_ENGINE_MODEL_IDS,
  RETIRED_MODEL_ENGINE_COMPAT_MAP,
  isRetiredCompatModel,
  retiredModelCompatEntry,
  retiredModelEngine,
  cursorFamilyHasEffortAxis,
  cursorFamilyPublicLabel,
  cursorModelById,
  cursorModelIdFromPublic,
  isClassifierSideQuery,
  parseCursorFamilyPublicId,
  parsePlatformReasoningEffort,
  publicCursorFamilyModelId,
  publicCursorModelId,
  resolveCursorPublicModel,
  DEFAULT_CURSOR_CONTEXT_TIER,
  DEFAULT_CODEX_ENGINE_MODEL,
  PLATFORM_REASONING_EFFORTS,
  boxClaudeRunner,
  cursorFamilyDefaultEffort,
  cursorFamilyDefaultFast,
  cursorFamilyEfforts,
  cursorFamilySupportsContextTier,
  cursorFamilySupportsFast,
  cursorCredentialModelFamily,
  findCursorEngineModel,
  isCodexEngineModel,
  isCodexLongContextModel,
  isCursorContextTier,
  isCursorEngineModel,
  cursorModelSupportsContextTier,
  contextFamilyByModelId,
  contextFamilyCollapsedByDefault,
  projectContextWindowForCursorTier,
  isZcodeEngineModel,
  modelReasoningPolicy,
  codexModelRequiresRuntimeContextTierCapability,
  codexTransportModelId,
  zcodeTransportModelId,
  GROK_ENGINE_MODELS,
  GROK_ENGINE_MODEL_IDS,
  ZCODE_ENGINE_MODELS,
  ZCODE_ENGINE_MODEL_IDS,
  ZCODE_HOSTED_PERMISSION_MODE,
  ZCODE_TRANSPORT_CANONICAL_IDS,
  antigravityAllowedUpstreamModels,
  antigravityCanonicalModelForUpstream,
  antigravityCliModelId,
  antigravityDirectoryUpstreamModels,
  antigravitySwarmAllowedUpstreamModels,
  isAntigravityEngineModel,
  isAntigravitySwarmMemberModel,
  DEFAULT_PI_ENGINE_MODEL,
  PI_ENGINE_MODELS,
  PI_ENGINE_MODEL_IDS,
  isPiEngineModel,
  piTransportModelId,
  piTransportProviderId,
  type PiEngineModelId,
  type PiEngineModelSpec,
} from '../engineModels.js'

describe('GPT-5.6 / GPT-6 engine model authority', () => {
  test('active CODEX_ENGINE_MODELS excludes retired GPT-5.6 & GPT-6 Sol while RETIRED_MODEL_ENGINE_COMPAT_MAP preserves historical compat', () => {
    assert.deepEqual(ACTIVE_CODEX_ENGINE_MODEL_IDS, [
      'gpt-6-astra',
      'gpt-6-astra-1m',
      'gpt-6.1-sol',
      'gpt-6.1-sol-1m',
      'gpt-6-luna',
      'gpt-6-luna-1m',
      'gpt-6.2-astra',
      'gpt-6.2-astra-1m',
      'gpt-6.2-sol',
      'gpt-6.2-sol-1m',
      'gpt-6.3-astra',
      'gpt-6.3-astra-400k',
      'gpt-6.3-astra-1m',
    ])
    assert.deepEqual(RETIRED_CODEX_ENGINE_MODEL_IDS, [
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.6-sol-1m',
      'gpt-5.6-terra-1m',
      'gpt-5.6-luna-1m',
      'gpt-6-sol',
      'gpt-6-sol-1m',
    ])
    assert.deepEqual(CODEX_ENGINE_MODEL_IDS, [
      ...ACTIVE_CODEX_ENGINE_MODEL_IDS,
      ...RETIRED_CODEX_ENGINE_MODEL_IDS,
    ])
    assert.equal(Object.isFrozen(RETIRED_MODEL_ENGINE_COMPAT_MAP), true)
    assert.equal(isRetiredCompatModel('gpt-5.6-sol'), true)
    assert.equal(isRetiredCompatModel('gpt-6-sol'), true)
    assert.equal(isRetiredCompatModel('cursor-grok-4.5-high'), true)
    assert.equal(isRetiredCompatModel('cc5-remote-t1555u'), true)
    assert.equal(isRetiredCompatModel('gpt-6.2-astra'), false)
    assert.equal(retiredModelEngine('gpt-5.6-sol'), 'codex')
    assert.equal(retiredModelEngine('cursor-grok-4.5-high'), 'cursor')
    assert.equal(retiredModelEngine('cc5-remote-t1555u'), 'ccb')
    assert.equal(retiredModelCompatEntry('gpt-6-sol-1m')?.retired, true)
    for (const id of RETIRED_CODEX_ENGINE_MODEL_IDS) {
      assert.equal(CODEX_ENGINE_MODELS.some((m) => (m.id as string) === id), false, `retired ${id} must not be in active CODEX_ENGINE_MODELS`)
    }
    assert.equal(DEFAULT_CODEX_ENGINE_MODEL, 'gpt-6.3-astra')
    assert.equal(isCodexLongContextModel('gpt-6-astra'), false)
    assert.equal(isCodexLongContextModel('gpt-6-astra-1m'), true)
    assert.equal(codexTransportModelId('gpt-6-astra-1m'), 'gpt-6-astra')
    assert.equal(modelReasoningPolicy('gpt-6-astra').codexModelDefault, 'xhigh')
    assert.equal(modelReasoningPolicy('gpt-6-astra-1m').codexModelDefault, 'xhigh')
    assert.equal(modelReasoningPolicy('gpt-6.1-sol').codexModelDefault, 'medium')
    assert.equal(modelReasoningPolicy('gpt-6.1-sol-1m').codexModelDefault, 'medium')
    assert.equal(modelReasoningPolicy('gpt-6-sol').codexModelDefault, 'medium')
    assert.equal(modelReasoningPolicy('gpt-6-luna').codexModelDefault, 'medium')
    assert.equal(codexTransportModelId('gpt-6.1-sol-1m'), 'gpt-6.1-sol')
    assert.equal(codexTransportModelId('gpt-6-sol-1m'), 'gpt-6-sol')
    assert.equal(isCodexLongContextModel('gpt-6.1-sol-1m'), true)
    assert.equal(isCodexLongContextModel('gpt-6.1-sol'), false)
    assert.equal(codexTransportModelId('gpt-6-luna-1m'), 'gpt-6-luna')
    assert.equal(isCodexLongContextModel('gpt-6-sol-1m'), true)
    assert.equal(isCodexLongContextModel('gpt-6-luna'), false)
    assert.equal(isCodexEngineModel('gpt-6'), false)
    for (const id of CODEX_ENGINE_MODEL_IDS) assert.equal(isCodexEngineModel(id), true)
    assert.equal(isCodexEngineModel('gpt-5.5'), false)
    assert.equal(isCodexEngineModel('gpt-5.6-ultra'), false)
    assert.equal(isCodexLongContextModel('gpt-5.6-sol'), false)
    assert.equal(isCodexLongContextModel('gpt-5.6-sol-1m'), true)
    assert.equal(codexTransportModelId('gpt-5.6-sol-1m'), 'gpt-5.6-sol')
    assert.equal(codexTransportModelId('gpt-5.6-sol'), 'gpt-5.6-sol')
    assert.equal(modelReasoningPolicy('gpt-5.6-sol-1m').codexModelDefault, 'xhigh')
  })

  test('platform effort excludes ultra and preserves per-model defaults', () => {
    assert.deepEqual(PLATFORM_REASONING_EFFORTS, [
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    assert.equal(modelReasoningPolicy('gpt-5.6-sol').codexModelDefault, 'xhigh')
    assert.equal(modelReasoningPolicy('gpt-5.6-terra').codexModelDefault, 'xhigh')
    assert.equal(modelReasoningPolicy('gpt-5.6-luna').codexModelDefault, 'medium')
    assert.equal(modelReasoningPolicy('gpt-5.6-sol').supported.includes('ultra' as never), false)
  })

  test('context-tier families: new GPT-6 families expanded and legacy commercial GPT-5.6 context contract preserved', () => {
    assert.deepEqual(
      CONTEXT_TIER_FAMILIES.map((f) => f.family),
      ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'kimi-k3'],
    )
    assert.deepEqual(
      CONTEXT_TIER_FAMILIES.filter((f) => f.collapsedByDefault).map((f) => f.family),
      ['gpt-5.6-terra', 'gpt-5.6-luna'],
    )
    assert.equal(contextFamilyCollapsedByDefault('gpt-6.3-astra'), false)
    assert.equal(contextFamilyCollapsedByDefault('gpt-6.2-astra'), false)
    assert.equal(contextFamilyCollapsedByDefault('gpt-6.2-sol'), false)
    assert.equal(contextFamilyCollapsedByDefault('gpt-6-astra'), false)
    assert.equal(contextFamilyCollapsedByDefault('gpt-6.1-sol'), false)
    assert.equal(contextFamilyCollapsedByDefault('gpt-6-luna'), false)
    assert.equal(isCodexEngineModel('gpt-6.3-astra'), true)
    const middle = 'gpt-6.3-astra-400k'
    assert.equal(isCodexEngineModel(middle), true)
    assert.equal(isCodexLongContextModel(middle), true)
    assert.equal(codexTransportModelId(middle), 'gpt-6.3-astra')
    assert.equal(contextFamilyByModelId(middle), contextFamilyByModelId('gpt-6.3-astra'))
    assert.deepEqual(modelReasoningPolicy(middle), modelReasoningPolicy('gpt-6.3-astra'))
    assert.equal(isCodexEngineModel('gpt-6.3-astra-1m'), true)
    assert.equal(isCodexLongContextModel('gpt-6.3-astra-1m'), true)
    assert.equal(isCodexLongContextModel('gpt-6.3-astra'), false)
    assert.equal(codexTransportModelId('gpt-6.3-astra'), 'gpt-6.3-astra')
    assert.equal(codexTransportModelId('gpt-6.3-astra-1m'), 'gpt-6.3-astra')
    assert.deepEqual(modelReasoningPolicy('gpt-6.3-astra'), {
      supported: ['low', 'medium', 'high', 'xhigh', 'max'],
      codexModelDefault: 'xhigh',
    })
    assert.deepEqual(modelReasoningPolicy('gpt-6.3-astra-1m'), {
      supported: ['low', 'medium', 'high', 'xhigh', 'max'],
      codexModelDefault: 'xhigh',
    })
    assert.equal(contextFamilyByModelId('gpt-6.3-astra-1m')?.family, 'gpt-6.3-astra')
    assert.equal(isCodexEngineModel('gpt-6.2-astra'), true)
    assert.equal(isCodexEngineModel('gpt-6.2-astra-1m'), true)
    assert.equal(isCodexEngineModel('gpt-6.2-sol'), true)
    assert.equal(isCodexEngineModel('gpt-6.2-sol-1m'), true)
    assert.equal(isCodexLongContextModel('gpt-6.2-astra-1m'), true)
    assert.equal(isCodexLongContextModel('gpt-6.2-sol-1m'), true)
    assert.equal(isCodexLongContextModel('gpt-6.2-astra'), false)
    assert.equal(isCodexLongContextModel('gpt-6.2-sol'), false)
    assert.equal(codexTransportModelId('gpt-6.2-astra'), 'gpt-6.2-astra')
    assert.equal(codexTransportModelId('gpt-6.2-astra-1m'), 'gpt-6.2-astra')
    assert.equal(codexTransportModelId('gpt-6.2-sol'), 'gpt-6.2-sol')
    assert.equal(codexTransportModelId('gpt-6.2-sol-1m'), 'gpt-6.2-sol')
    assert.deepEqual(modelReasoningPolicy('gpt-6.2-astra'), {
      supported: ['low', 'medium', 'high', 'xhigh', 'max'],
      codexModelDefault: 'xhigh',
    })
    assert.deepEqual(modelReasoningPolicy('gpt-6.2-astra-1m'), {
      supported: ['low', 'medium', 'high', 'xhigh', 'max'],
      codexModelDefault: 'xhigh',
    })
    assert.deepEqual(modelReasoningPolicy('gpt-6.2-sol'), {
      supported: ['low', 'medium', 'high', 'xhigh', 'max'],
      codexModelDefault: 'medium',
    })
    assert.deepEqual(modelReasoningPolicy('gpt-6.2-sol-1m'), {
      supported: ['low', 'medium', 'high', 'xhigh', 'max'],
      codexModelDefault: 'medium',
    })
    assert.equal(contextFamilyByModelId('gpt-5.6-sol')?.family, 'gpt-5.6-sol')
    assert.equal(contextFamilyCollapsedByDefault('gpt-5.6-sol'), false)
    assert.equal(contextFamilyCollapsedByDefault('gpt-5.6-terra'), true)
    assert.equal(contextFamilyCollapsedByDefault('gpt-5.6-luna'), true)
    for (const id of ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'] as const) {
      const standard = contextFamilyByModelId(id)!
      const long = contextFamilyByModelId(`${id}-1m`)!
      assert.equal(standard.family, id)
      assert.deepEqual(long, standard)
      assert.equal(long.standardId, id)
      assert.equal(long.longId, `${id}-1m`)
    }
    assert.equal(contextFamilyByModelId('gpt-6-sol'), undefined)
    assert.equal(contextFamilyByModelId('gpt-6-sol-1m'), undefined)
    assert.equal(contextFamilyCollapsedByDefault('kimi-k3'), false)
    assert.equal(contextFamilyByModelId('gpt-6.2-astra-1m')?.family, 'gpt-6.2-astra')
    assert.equal(contextFamilyByModelId('gpt-6.2-sol-1m')?.family, 'gpt-6.2-sol')
    assert.equal(contextFamilyByModelId('gpt-6-astra-1m')?.family, 'gpt-6-astra')
    assert.equal(contextFamilyByModelId('gpt-6.1-sol-1m')?.family, 'gpt-6.1-sol')
    assert.equal(contextFamilyByModelId('gpt-6-luna-1m')?.family, 'gpt-6-luna')
    assert.equal(COLLAPSED_CONTEXT_FAMILY_GROUP_LABEL, '更多模型')
    for (const family of CONTEXT_TIER_FAMILIES) {
      if (family.family === 'kimi-k3') continue
      assert.equal(isCodexEngineModel(family.standardId), true, family.standardId)
      assert.equal(isCodexEngineModel(family.longId), true, family.longId)
    }
  })

  test('static-provider effort policy is projected from the same registry', () => {
    assert.deepEqual(modelReasoningPolicy('glm-5.2').supported, ['high', 'max'])
    assert.deepEqual(modelReasoningPolicy('MiniMax-M3').supported, [])
    assert.deepEqual(modelReasoningPolicy('deepseek-v4-pro').supported, PLATFORM_REASONING_EFFORTS)
  })

  test('codexModelRequiresRuntimeContextTierCapability guards 400K & future local aliases without breaking base or legacy 1M models', () => {
    assert.equal(CODEX_CONTEXT_TIER_CAPABILITY, 'codex-context-tiers-v1')
    assert.equal(codexModelRequiresRuntimeContextTierCapability(CODEX_ASTRA_400K_ID), true)
    assert.equal(codexModelRequiresRuntimeContextTierCapability(CODEX_ASTRA_400K_ID, 'gpt-6.3-astra'), true)
    assert.equal(codexModelRequiresRuntimeContextTierCapability(CODEX_ASTRA_400K_ID, CODEX_ASTRA_400K_ID), true)
    // Future local catalog aliases whose upstream base differs from modelId also require the capability
    assert.equal(codexModelRequiresRuntimeContextTierCapability('gpt-6.4-astra-400k', 'gpt-6.4-astra'), true)
    assert.equal(codexModelRequiresRuntimeContextTierCapability('gpt-6.4-sol-512k', 'gpt-6.4-sol'), true)
    // Base models remain unaffected on older runtimes
    assert.equal(codexModelRequiresRuntimeContextTierCapability('gpt-6.3-astra'), false)
    assert.equal(codexModelRequiresRuntimeContextTierCapability('gpt-6.3-astra', 'gpt-6.3-astra'), false)
    assert.equal(codexModelRequiresRuntimeContextTierCapability('gpt-6.4-astra', 'gpt-6.4-astra'), false)
    assert.equal(codexModelRequiresRuntimeContextTierCapability('gpt-6.2-sol', null), false)
    // Legacy -1m models already baked into older container runtimes stay allowed
    for (const [legacyId, baseId] of [
      ['gpt-6-astra-1m', 'gpt-6-astra'],
      ['gpt-6.1-sol-1m', 'gpt-6.1-sol'],
      ['gpt-6-luna-1m', 'gpt-6-luna'],
      ['gpt-6.2-astra-1m', 'gpt-6.2-astra'],
      ['gpt-6.2-sol-1m', 'gpt-6.2-sol'],
      ['gpt-6.3-astra-1m', 'gpt-6.3-astra'],
      ['gpt-5.6-sol-1m', 'gpt-5.6-sol'],
      ['gpt-5.6-terra-1m', 'gpt-5.6-terra'],
      ['gpt-5.6-luna-1m', 'gpt-5.6-luna'],
      ['gpt-6-sol-1m', 'gpt-6-sol'],
    ] as const) {
      assert.equal(codexModelRequiresRuntimeContextTierCapability(legacyId), false, legacyId)
      assert.equal(codexModelRequiresRuntimeContextTierCapability(legacyId, baseId), false, `${legacyId} -> ${baseId}`)
    }
    assert.equal(codexModelRequiresRuntimeContextTierCapability(null), false)
    assert.equal(codexModelRequiresRuntimeContextTierCapability(undefined), false)
    assert.equal(codexModelRequiresRuntimeContextTierCapability('   '), false)
  })
})

describe('Grok Build engine model authority', () => {
  test('pins grok-build onto grok-4.7', () => {
    assert.deepEqual(GROK_ENGINE_MODELS, [
      { id: 'grok-build', displayName: 'Grok 4.7', upstreamModel: 'grok-4.7' },
      { id: 'grok-build-fast', displayName: 'Grok 4.7 Fast', upstreamModel: 'grok-4.7-build-fast' },
    ])
  })
})

describe('Cursor engine model authority', () => {
  test('pins CLI families with effort/fast metadata and excludes GPT/Codex entries', () => {
    // 74 active cursor models (retired cursor-grok-4.5-high archived in RETIRED_MODEL_ENGINE_COMPAT_MAP)
    assert.equal(CURSOR_ENGINE_MODELS.length, 74)
    assert.equal(ACTIVE_CURSOR_ENGINE_MODEL_IDS.length, 74)
    assert.deepEqual(RETIRED_CURSOR_ENGINE_MODEL_IDS, ['cursor-grok-4.5-high'])
    assert.equal(CURSOR_ENGINE_MODEL_IDS.length, 75)
    assert.equal(CURSOR_ENGINE_MODELS.some((m) => (m.id as string) === 'cursor-grok-4.5-high'), false)
    assert.equal(isCursorEngineModel('cursor-grok-4.5-high'), true)
    assert.equal(cursorModelById('cursor-grok-4.5-high')?.family, 'grok-4.5')
    assert.equal(CURSOR_ENGINE_MODELS[0].id, 'cursor-auto')
    assert.deepEqual(
      CURSOR_ENGINE_MODELS.find((m) => m.id === 'cursor-grok-4.6-high'),
      {
        id: 'cursor-grok-4.6-high',
        displayName: 'Grok 4.6 High',
        upstreamModel: 'cursor-grok-4.6-high',
        family: 'grok-4.6',
        familyLabel: 'Grok 4.6',
        effort: 'high',
        fast: false,
      },
    )
    assert.equal(
      CURSOR_ENGINE_MODELS.find((m) => m.id === 'cursor-auto')?.familyLabel,
      'Cursor Auto',
    )
    assert.equal(
      CURSOR_ENGINE_MODELS.find((m) => m.id === 'cursor-auto')?.displayName,
      'Cursor Auto',
    )
    assert.equal(
      CURSOR_ENGINE_MODELS.find((m) => m.id === 'cursor-opus-5-high')?.displayName,
      'Opus 5 High',
    )
    assert.equal(
      CURSOR_ENGINE_MODELS.find((m) => m.id === 'cursor-fable-5.1-xhigh')?.displayName,
      'Fable 5.1 Extra High (Non-ZDR)',
    )
    assert.equal(
      CURSOR_ENGINE_MODELS.find((m) => m.id === 'cursor-composer-2.5')?.familyLabel,
      'Composer 2.5',
    )
    for (const model of CURSOR_ENGINE_MODELS) {
      if (model.family === 'auto') continue
      assert.equal(model.familyLabel.startsWith('Cursor '), false, model.id)
      assert.equal(model.displayName.startsWith('Cursor '), false, model.id)
    }
    assert.equal(
      findCursorEngineModel('opus-5', 'high', true)?.upstreamModel,
      'claude-opus-5-thinking-high-fast',
    )
    assert.equal(
      findCursorEngineModel('opus-4.8', 'high', true)?.upstreamModel,
      'claude-opus-4-8-thinking-high-fast',
    )
    assert.deepEqual(cursorFamilyEfforts('opus-4.8'), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(cursorFamilySupportsFast('opus-4.8'), true)
    assert.equal(findCursorEngineModel('composer-2.5', null, false)?.upstreamModel, 'composer-2.5')
    assert.deepEqual(cursorFamilyEfforts('grok-4.7'), ['low', 'medium', 'high', 'xhigh'])
    assert.equal(cursorFamilySupportsFast('grok-4.7'), true)
    assert.equal(
      findCursorEngineModel('grok-4.7', 'high', false)?.upstreamModel,
      'grok-4.7-high',
    )
    assert.equal(
      findCursorEngineModel('grok-4.7', 'xhigh', true)?.upstreamModel,
      'grok-4.7-xhigh-fast',
    )
    assert.deepEqual(cursorFamilyEfforts('grok-4.6'), ['low', 'medium', 'high', 'xhigh'])
    assert.equal(cursorFamilySupportsFast('fable-5'), false)
    assert.equal(cursorFamilySupportsFast('fable-5.1'), false)
    assert.deepEqual(cursorFamilyEfforts('fable-5.1'), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(
      findCursorEngineModel('fable-5.1', 'high', false)?.upstreamModel,
      'claude-fable-5-1-thinking-high',
    )
    assert.equal(findCursorEngineModel('fable-5.1', 'high', true), undefined)
    assert.equal(cursorFamilySupportsFast('gemini-3.8-flash'), false)
    assert.deepEqual(cursorFamilyEfforts('gemini-3.8-flash'), ['low', 'medium', 'high'])
    assert.equal(
      findCursorEngineModel('gemini-3.8-flash', 'high', false)?.upstreamModel,
      'gemini-3.8-flash-high',
    )
    assert.equal(findCursorEngineModel('gemini-3.8-flash', 'xhigh', false), undefined)
    assert.equal(findCursorEngineModel('gemini-3.8-flash', 'high', true), undefined)
    assert.equal(
      CURSOR_ENGINE_MODELS.find((m) => m.id === 'cursor-gemini-3.8-flash-medium')?.displayName,
      'Gemini 3.8 Flash Medium',
    )
    assert.equal(cursorFamilySupportsContextTier('gemini-3.8-flash'), false)
    assert.equal(cursorFamilyDefaultFast('composer-2.5'), false)
    assert.equal(cursorFamilyDefaultFast('grok-4.6'), false)
    assert.equal(modelReasoningPolicy('cursor-grok-4.6-high').supported.length, 0)
    for (const id of CURSOR_ENGINE_MODEL_IDS) assert.equal(isCursorEngineModel(id), true)
    assert.equal(isCursorEngineModel('gpt-5.6-sol-medium'), false)
    assert.equal(isCursorEngineModel('gpt-5.3-codex'), false)
    assert.equal(isCursorEngineModel('cursor-auto --force'), false)
    assert.equal(cursorCredentialModelFamily('cursor-auto'), 'cursor_models')
    assert.equal(cursorCredentialModelFamily('cursor-grok-4.6-high'), 'cursor_models')
    assert.equal(cursorCredentialModelFamily('cursor-grok-4.7-high'), 'cursor_models')
    assert.equal(cursorCredentialModelFamily('grok-4.7-high-fast'), 'cursor_models')
    assert.equal(cursorCredentialModelFamily('composer-2.5-fast'), 'cursor_models')
    assert.equal(cursorCredentialModelFamily('cursor-opus-5-high'), 'other_models')
    assert.equal(cursorCredentialModelFamily('claude-fable-5-thinking-high'), 'other_models')
    assert.equal(cursorCredentialModelFamily('cursor-fable-5.1-high'), 'other_models')
    assert.equal(cursorCredentialModelFamily('cursor-sonnet-5-high'), 'other_models')
    assert.equal(cursorFamilySupportsFast('sonnet-5'), false)
    assert.deepEqual(cursorFamilyEfforts('sonnet-5'), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(findCursorEngineModel('sonnet-5', 'high', false)?.upstreamModel, 'claude-sonnet-5-thinking-high')
    assert.equal(cursorCredentialModelFamily('cursor-gemini-3.8-flash-high'), 'other_models')
    assert.equal(cursorCredentialModelFamily('gemini-3.8-flash-low'), 'other_models')
    assert.equal(cursorFamilySupportsFast('gpt-5.6-luna-sand'), true)
    assert.deepEqual(cursorFamilyEfforts('gpt-5.6-luna-sand'), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(
      findCursorEngineModel('gpt-5.6-luna-sand', 'high', false)?.upstreamModel,
      'gpt-5.6-luna-high',
    )
    assert.equal(cursorCredentialModelFamily('cursor-gpt-5.6-luna-high'), 'other_models')
    assert.equal(cursorFamilyHasEffortAxis('gemini-3.1-pro'), false)
    assert.equal(findCursorEngineModel('gemini-3.1-pro', null, false)?.upstreamModel, 'gemini-3.1-pro')
    assert.equal(cursorCredentialModelFamily('cursor-gemini-3.1-pro'), 'other_models')
    assert.equal(publicCursorFamilyModelId('cursor-gpt-5.6-luna-high-fast'), 'gpt-5.6-luna-sand-fast')
    assert.equal(cursorModelIdFromPublic('gpt-5.6-luna'), null)
  })

  test('public id strips the engine prefix and round-trips back to the internal id', () => {
    assert.equal(publicCursorModelId('cursor-fable-5.1-high'), 'fable-5.1-high')
    assert.equal(publicCursorModelId('cursor-grok-4.6-high-fast'), 'grok-4.6-high-fast')
    // Non-cursor ids pass through untouched so mixed lists need no branching.
    assert.equal(publicCursorModelId('gpt-5.6-sol'), 'gpt-5.6-sol')
    assert.equal(publicCursorModelId('cursor-not-a-model'), 'cursor-not-a-model')
    for (const id of CURSOR_ENGINE_MODEL_IDS) {
      const pub = publicCursorModelId(id)
      assert.equal(pub.startsWith(CURSOR_ENGINE_ID_PREFIX), false)
      assert.equal(cursorModelIdFromPublic(pub), id)
      assert.equal(cursorModelIdFromPublic(id), id)
    }
    // Public ids are unique — no two distinct internal ids collapse onto the same external name.
    assert.equal(
      new Set(CURSOR_ENGINE_MODEL_IDS.map(publicCursorModelId)).size,
      new Set(CURSOR_ENGINE_MODEL_IDS).size,
    )
    assert.equal(cursorModelIdFromPublic('gpt-5.6-sol'), null)
    assert.equal(cursorModelIdFromPublic('fable-5.1-high --force'), null)
    assert.equal(cursorModelIdFromPublic(''), null)
    assert.equal(cursorModelIdFromPublic(null), null)
    assert.equal(cursorModelIdFromPublic(undefined), null)
  })

  test('family-level public ids drop the effort suffix but keep the fast axis', () => {
    // Every active family that carries an effort axis is family-addressable; retired grok-4.5 is archived.
    assert.deepEqual([...CURSOR_EFFORT_FAMILIES].sort(), [
      'fable-5', 'fable-5.1', 'gemini-3.8-flash', 'gpt-5.6-luna-sand', 'grok-4.6', 'grok-4.7', 'opus-4.8', 'opus-5', 'sonnet-5',
    ])
    assert.equal(cursorFamilyHasEffortAxis('fable-5.1'), true)
    assert.equal(cursorFamilyHasEffortAxis('auto'), false)
    assert.equal(cursorFamilyHasEffortAxis('composer-2.5'), false)
    // Haiku 4.5 (2026-09-08): single Sand tier `claude-haiku-4-5`, no thinking axis → public id is the family.
    assert.equal(cursorFamilyHasEffortAxis('haiku-4.5'), false)
    assert.equal(publicCursorFamilyModelId('cursor-haiku-4.5'), 'haiku-4.5')
    assert.equal(cursorModelIdFromPublic('haiku-4.5'), 'cursor-haiku-4.5')
    assert.equal(findCursorEngineModel('haiku-4.5', null, false)?.upstreamModel, 'claude-haiku-4-5')
    assert.deepEqual(resolveCursorPublicModel('haiku-4.5', 'max'), {
      internalId: 'cursor-haiku-4.5', family: 'haiku-4.5', effort: null, fast: false, effortSource: 'pinned',
    })
    assert.equal(cursorCredentialModelFamily('cursor-haiku-4.5'), 'other_models')
    assert.equal(cursorFamilyHasEffortAxis('box-claude-opus'), false)
    assert.equal(cursorFamilyDefaultEffort('box-claude-opus'), null)
    assert.equal(cursorFamilyDefaultEffort('box-claude-sonnet'), null)
    assert.equal(cursorFamilyDefaultEffort('box-claude-haiku'), null)
    assert.equal(findCursorEngineModel('box-claude-opus', null, false)?.upstreamModel, 'claude-opus-5-5')
    assert.equal(findCursorEngineModel('box-claude-sonnet', null, false)?.upstreamModel, 'claude-sonnet-5')
    assert.equal(findCursorEngineModel('box-claude-haiku', null, false)?.upstreamModel, 'claude-haiku-4-5')
    // Haiku 5.5 is a different model, not an effort row of Haiku 4.5: its own family.
    assert.equal(cursorFamilyDefaultEffort('box-claude-haiku-5-5'), null)
    assert.equal(cursorFamilyHasEffortAxis('box-claude-haiku-5-5'), false)
    assert.equal(findCursorEngineModel('box-claude-haiku-5-5', null, false)?.upstreamModel, 'claude-haiku-5-5')
    assert.equal(publicCursorModelId('box-claude-haiku-5-5'), 'box-claude-haiku-5-5')
    assert.equal(cursorModelIdFromPublic('box-claude-haiku-5-5'), 'box-claude-haiku-5-5')
    assert.equal(boxClaudeRunner('box-claude-haiku-5-5'), 'interactive')
    assert.equal(publicCursorModelId('box-claude-opus-5-5'), 'box-claude-opus-5-5')
    assert.equal(cursorModelIdFromPublic('box-claude-opus-5-5'), 'box-claude-opus-5-5')

    assert.equal(publicCursorFamilyModelId('cursor-fable-5.1-high'), 'fable-5.1')
    assert.equal(publicCursorFamilyModelId('cursor-fable-5.1-low'), 'fable-5.1')
    assert.equal(publicCursorFamilyModelId('cursor-grok-4.6-xhigh-fast'), 'grok-4.6-fast')
    assert.equal(publicCursorFamilyModelId('cursor-grok-4.6-low'), 'grok-4.6')
    assert.equal(publicCursorFamilyModelId('cursor-grok-4.7-high-fast'), 'grok-4.7-fast')
    assert.equal(publicCursorFamilyModelId('cursor-grok-4.7-low'), 'grok-4.7')
    assert.equal(publicCursorFamilyModelId('cursor-gemini-3.8-flash-medium'), 'gemini-3.8-flash')
    // Families without an effort axis keep their single public id.
    assert.equal(publicCursorFamilyModelId('cursor-auto'), 'auto')
    assert.equal(publicCursorFamilyModelId('cursor-composer-2.5-fast'), 'composer-2.5-fast')
    // Non-cursor ids pass through untouched.
    assert.equal(publicCursorFamilyModelId('gpt-6-astra'), 'gpt-6-astra')
    assert.equal(publicCursorFamilyModelId('cursor-not-a-model'), 'cursor-not-a-model')
    // The external surface never leaks the engine name or a thinking-depth suffix.
    for (const id of CURSOR_ENGINE_MODEL_IDS) {
      const pub = publicCursorFamilyModelId(id)
      assert.equal(pub.startsWith(CURSOR_ENGINE_ID_PREFIX), false)
      assert.equal(/-(low|medium|high|xhigh|max)(-fast)?$/.test(pub), false, pub)
    }

    assert.equal(cursorFamilyPublicLabel('fable-5.1', false), 'Fable 5.1')
    assert.equal(cursorFamilyPublicLabel('grok-4.6', true), 'Grok 4.6 Fast')
    assert.equal(cursorFamilyPublicLabel('auto', false), 'Cursor Auto')

    assert.deepEqual(parseCursorFamilyPublicId('fable-5.1'), { family: 'fable-5.1', fast: false })
    assert.deepEqual(parseCursorFamilyPublicId('grok-4.6-fast'), { family: 'grok-4.6', fast: true })
    // `-fast` only where the family really has fast variants.
    assert.equal(parseCursorFamilyPublicId('fable-5.1-fast'), null)
    // Effort-suffixed ids, engine-prefixed ids and non-effort families are not family ids.
    assert.equal(parseCursorFamilyPublicId('fable-5.1-high'), null)
    assert.equal(parseCursorFamilyPublicId('cursor-fable-5.1'), null)
    assert.equal(parseCursorFamilyPublicId('auto'), null)
    assert.equal(parseCursorFamilyPublicId('composer-2.5'), null)
    assert.equal(parseCursorFamilyPublicId('gpt-6-astra'), null)
    assert.equal(parseCursorFamilyPublicId(''), null)
    assert.equal(parseCursorFamilyPublicId(undefined), null)
  })

  test('isClassifierSideQuery matches Claude Code auto-mode classifier shape only', () => {
    // yoloClassifier.ts stage 1: max_tokens 64, stop_sequences ['</block>'], no tools.
    assert.equal(isClassifierSideQuery({ max_tokens: 64, stop_sequences: ['</block>'] }), true)
    assert.equal(isClassifierSideQuery({ max_tokens: 64, stop_sequences: ['</block>'], tools: [] }), true)
    // alwaysOnThinking padding (+2048) still under the cap? No — 2112 > 512; that path only exists for ant builds.
    assert.equal(isClassifierSideQuery({ max_tokens: 256, stop_sequences: ['</block>'] }), true)
    // Ordinary chat turn: big max_tokens, no stop_sequences, tools present.
    assert.equal(isClassifierSideQuery({ max_tokens: 32000, tools: [{ name: 'Bash' }] }), false)
    assert.equal(isClassifierSideQuery({ max_tokens: 32000, stop_sequences: ['x'] }), false)
    // Small max_tokens alone is not enough (short chat replies are legitimate).
    assert.equal(isClassifierSideQuery({ max_tokens: 64 }), false)
    assert.equal(isClassifierSideQuery({ max_tokens: 64, stop_sequences: [] }), false)
    // Tools present → not a classifier (legacy tool-based classifier is out of scope; it sets tool_choice).
    assert.equal(isClassifierSideQuery({ max_tokens: 64, stop_sequences: ['</block>'], tools: [{ name: 'x' }] }), false)
    assert.equal(isClassifierSideQuery({}), false)
    assert.equal(CLASSIFIER_SIDE_QUERY_MAX_TOKENS, 512)
  })

  test('parsePlatformReasoningEffort accepts the five platform levels case-insensitively', () => {
    assert.equal(parsePlatformReasoningEffort('low'), 'low')
    assert.equal(parsePlatformReasoningEffort(' XHigh '), 'xhigh')
    assert.equal(parsePlatformReasoningEffort('max'), 'max')
    // Claude Code's `auto` and non-strings are "no preference", not an error.
    assert.equal(parsePlatformReasoningEffort('auto'), undefined)
    assert.equal(parsePlatformReasoningEffort('ultra'), undefined)
    assert.equal(parsePlatformReasoningEffort(3), undefined)
    assert.equal(parsePlatformReasoningEffort(undefined), undefined)
    assert.equal(parsePlatformReasoningEffort(null), undefined)
  })

  test('resolveCursorPublicModel maps family + client effort to one internal variant', () => {
    // Family id + effort the family offers → honoured verbatim.
    assert.deepEqual(resolveCursorPublicModel('fable-5.1', 'low'), {
      internalId: 'cursor-fable-5.1-low', family: 'fable-5.1', effort: 'low', fast: false, effortSource: 'request',
    })
    assert.deepEqual(resolveCursorPublicModel('fable-5.1', 'max'), {
      internalId: 'cursor-fable-5.1-max', family: 'fable-5.1', effort: 'max', fast: false, effortSource: 'request',
    })
    assert.deepEqual(resolveCursorPublicModel('grok-4.6-fast', 'xhigh'), {
      internalId: 'cursor-grok-4.6-xhigh-fast', family: 'grok-4.6', effort: 'xhigh', fast: true, effortSource: 'request',
    })
    assert.deepEqual(resolveCursorPublicModel('grok-4.7-fast', 'high'), {
      internalId: 'cursor-grok-4.7-high-fast', family: 'grok-4.7', effort: 'high', fast: true, effortSource: 'request',
    })
    assert.equal(resolveCursorPublicModel('grok-4.7', 'max')?.internalId, 'cursor-grok-4.7-xhigh')
    assert.equal(resolveCursorPublicModel('grok-4.7', 'max')?.effortSource, 'clamped')
    // No client effort → family default (high).
    assert.deepEqual(resolveCursorPublicModel('sonnet-5', undefined), {
      internalId: 'cursor-sonnet-5-high', family: 'sonnet-5', effort: 'high', fast: false, effortSource: 'default',
    })
    // Claude Code `auto` / garbage → treated as "no preference".
    assert.equal(resolveCursorPublicModel('sonnet-5', 'auto')?.internalId, 'cursor-sonnet-5-high')
    assert.equal(resolveCursorPublicModel('sonnet-5', 'auto')?.effortSource, 'default')
    // Level the family does not offer → highest offered at or below it.
    assert.deepEqual(resolveCursorPublicModel('gemini-3.8-flash', 'max'), {
      internalId: 'cursor-gemini-3.8-flash-high', family: 'gemini-3.8-flash', effort: 'high', fast: false, effortSource: 'clamped',
    })
    assert.equal(resolveCursorPublicModel('grok-4.6', 'max')?.internalId, 'cursor-grok-4.6-xhigh')
    assert.equal(resolveCursorPublicModel('grok-4.6', 'max')?.effortSource, 'clamped')
    // grok-4.5 only ships `high`: anything, including `low`, lands on high.
    assert.equal(resolveCursorPublicModel('grok-4.5', 'low')?.internalId, 'cursor-grok-4.5-high')
    assert.equal(resolveCursorPublicModel('grok-4.5', 'low')?.effortSource, 'clamped')
    assert.equal(resolveCursorPublicModel('grok-4.5', 'high')?.effortSource, 'request')

    // Effort-suffixed public id or internal id → pinned; client effort is ignored.
    assert.deepEqual(resolveCursorPublicModel('fable-5.1-high', 'low'), {
      internalId: 'cursor-fable-5.1-high', family: 'fable-5.1', effort: 'high', fast: false, effortSource: 'pinned',
    })
    assert.equal(resolveCursorPublicModel('cursor-fable-5.1-xhigh', 'low')?.internalId, 'cursor-fable-5.1-xhigh')
    assert.deepEqual(resolveCursorPublicModel('auto', 'max'), {
      internalId: 'cursor-auto', family: 'auto', effort: null, fast: false, effortSource: 'pinned',
    })
    assert.equal(resolveCursorPublicModel('composer-2.5-fast', 'low')?.internalId, 'cursor-composer-2.5-fast')

    // Deployment-disabled variants are skipped: max off → xhigh; default high off → medium.
    const without = (...ids: string[]) => (id: string) => !ids.includes(id)
    assert.deepEqual(resolveCursorPublicModel('fable-5.1', 'max', without('cursor-fable-5.1-max')), {
      internalId: 'cursor-fable-5.1-xhigh', family: 'fable-5.1', effort: 'xhigh', fast: false, effortSource: 'clamped',
    })
    assert.equal(
      resolveCursorPublicModel('fable-5.1', undefined, without('cursor-fable-5.1-high'))?.internalId,
      'cursor-fable-5.1-medium',
    )
    // Nothing below the target → lowest offered.
    assert.equal(
      resolveCursorPublicModel('fable-5.1', 'low', without('cursor-fable-5.1-low'))?.internalId,
      'cursor-fable-5.1-medium',
    )
    // Whole family disabled → null (caller falls through to unknown-model handling).
    assert.equal(resolveCursorPublicModel('grok-4.5', 'high', () => false), null)
    // Pinned ids do not consult availability — the caller's pricing gate reports them.
    assert.equal(resolveCursorPublicModel('fable-5.1-high', undefined, () => false)?.internalId, 'cursor-fable-5.1-high')

    // Claude Code auto-mode classifier side-query → lowest offered level, regardless of client effort / default.
    assert.deepEqual(resolveCursorPublicModel('fable-5.1', 'high', () => true, { sideQuery: true }), {
      internalId: 'cursor-fable-5.1-low', family: 'fable-5.1', effort: 'low', fast: false, effortSource: 'classifier',
    })
    assert.equal(resolveCursorPublicModel('sonnet-5', undefined, () => true, { sideQuery: true })?.internalId, 'cursor-sonnet-5-low')
    // lowest *offered*: low disabled → medium.
    assert.equal(
      resolveCursorPublicModel('fable-5.1', 'max', without('cursor-fable-5.1-low'), { sideQuery: true })?.internalId,
      'cursor-fable-5.1-medium',
    )
    // Pinned ids stay pinned even for side-queries (explicit `-high` means high).
    assert.equal(resolveCursorPublicModel('fable-5.1-high', 'low', () => true, { sideQuery: true })?.effortSource, 'pinned')

    // Unknown ids → null.
    assert.equal(resolveCursorPublicModel('gpt-6-astra', 'high'), null)
    assert.equal(resolveCursorPublicModel('fable-5.1-fast', 'high'), null)
    assert.equal(resolveCursorPublicModel('fable-5.1 --force', 'high'), null)
    assert.equal(resolveCursorPublicModel('', 'high'), null)
    assert.equal(resolveCursorPublicModel(null, 'high'), null)
  })
})

describe('ZCode experimental engine model authority', () => {
  test('keeps canonical id separate from the 0.16.3 config upstream id', () => {
    assert.deepEqual(ZCODE_ENGINE_MODEL_IDS, ['zcode-experimental'])
    assert.equal(isZcodeEngineModel('zcode-experimental'), true)
    assert.equal(isZcodeEngineModel('zai/glm-5.1'), false)
    assert.equal(isZcodeEngineModel('zai-coding-plan/glm-5.3'), false)
    assert.equal(isZcodeEngineModel('glm-5.3-zai'), false)
    assert.equal(zcodeTransportModelId('zcode-experimental'), 'zai-coding-plan/glm-5.3')
    assert.equal(zcodeTransportModelId('glm-5.3-zai'), 'zai-coding-plan/glm-5.3')
    assert.equal(zcodeTransportModelId('zai-coding-plan/glm-5.3'), undefined)
    assert.equal(ZCODE_HOSTED_PERMISSION_MODE, 'yolo')
    assert.equal(modelReasoningPolicy('zcode-experimental').supported.length, 0)
  })
})

describe('Cursor context tier (300k default / 1M opt-in, turn-level execution axis)', () => {
  test('tier vocabulary + default + windows are pinned', () => {
    assert.deepEqual([...CURSOR_CONTEXT_TIERS], ['300k', '1m'])
    assert.equal(DEFAULT_CURSOR_CONTEXT_TIER, '300k')
    assert.equal(CURSOR_CONTEXT_TIER_WINDOW['300k'], 300_000)
    assert.equal(CURSOR_CONTEXT_TIER_WINDOW['1m'], 1_000_000)
    assert.equal(isCursorContextTier('300k'), true)
    assert.equal(isCursorContextTier('1m'), true)
    assert.equal(isCursorContextTier('1M'), false)
    assert.equal(isCursorContextTier('200k'), false)
    assert.equal(isCursorContextTier(null), false)
    assert.equal(isCursorContextTier(undefined), false)
  })

  test('exactly opus-5 / opus-4.8 / fable-5 / fable-5.1 / sonnet-5 families are tiered', () => {
    assert.deepEqual([...CURSOR_CONTEXT_TIER_FAMILIES], ['opus-5', 'opus-4.8', 'fable-5', 'fable-5.1', 'sonnet-5'])
    for (const model of CURSOR_ENGINE_MODELS) {
      assert.equal(
        cursorModelSupportsContextTier(model.id),
        CURSOR_CONTEXT_TIER_FAMILIES.includes(model.family),
        `${model.id} tier support must follow its family`,
      )
    }
    assert.equal(cursorFamilySupportsContextTier('auto'), false)
    assert.equal(cursorModelSupportsContextTier('gpt-5.6-sol'), false)
    assert.equal(cursorModelSupportsContextTier(null), false)
    assert.equal(cursorModelSupportsContextTier(undefined), false)
  })

  test('projectContextWindowForCursorTier only narrows, never widens, and passes through non-tier models', () => {
    // 缺省档 = 300k;显式 1m 保留目录上限(1M)
    assert.equal(projectContextWindowForCursorTier('cursor-fable-5.1-high', 1_000_000, null), 300_000)
    assert.equal(projectContextWindowForCursorTier('cursor-fable-5.1-high', 1_000_000, undefined), 300_000)
    assert.equal(projectContextWindowForCursorTier('cursor-fable-5.1-high', 1_000_000, '300k'), 300_000)
    assert.equal(projectContextWindowForCursorTier('cursor-fable-5.1-high', 1_000_000, '1m'), 1_000_000)
    assert.equal(projectContextWindowForCursorTier('cursor-opus-5-high', 1_000_000, '1m'), 1_000_000)
    assert.equal(projectContextWindowForCursorTier('cursor-opus-4.8-high', 1_000_000, '300k'), 300_000)
    // 目录窗口低于档位:取 min(不放宽)
    assert.equal(projectContextWindowForCursorTier('cursor-fable-5-high', 200_000, '1m'), 200_000)
    assert.equal(projectContextWindowForCursorTier('cursor-fable-5-high', 200_000, '300k'), 200_000)
    // null 窗口(目录未声明)透传
    assert.equal(projectContextWindowForCursorTier('cursor-fable-5-high', null, '1m'), null)
    // 非分档模型原样透传,无论 tier
    assert.equal(projectContextWindowForCursorTier('cursor-auto', 1_000_000, '300k'), 1_000_000)
    assert.equal(projectContextWindowForCursorTier('kimi-k3', 1_048_576, '300k'), 1_048_576)
    assert.equal(projectContextWindowForCursorTier('gpt-5.6-sol', 400_000, '1m'), 400_000)
  })
})

describe('Antigravity CLI engine model authority (OCV5-415)', () => {
  test('canonical ids stay separate from the 1.3.4 `agy models` ids', () => {
    assert.deepEqual(ANTIGRAVITY_ENGINE_MODEL_IDS, [
      'antigravity-gemini-3.8-flash',
      'antigravity-gemini-4-argon',
      'antigravity-gemini-4-carbon',
      'antigravity-gemini-4-hydrogen',
      'antigravity-gemini-4-neon',
      'antigravity-gemini-helium',
      'antigravity-orchestrator-carbon',
      'antigravity-orchestrator-neon',
      'antigravity-claude-sonnet-5.5',
      'antigravity-claude-opus-5.5',
      'antigravity-gpt-oss-120b',
    ])
    assert.equal(isAntigravityEngineModel('antigravity-gemini-3.8-flash'), true)
    assert.equal(isAntigravityEngineModel('antigravity-gemini-3.1-pro'), false)
    assert.equal(isAntigravityEngineModel('gemini-3.8-flash-high'), false)
    assert.equal(isAntigravityEngineModel('claude-sonnet-4-6'), false)
    assert.equal(isAntigravityEngineModel('cursor-gemini-3.8-flash'), false)
  })

  test('effort maps to an exact CLI id; unknown effort falls back to the model default', () => {
    assert.equal(antigravityCliModelId('antigravity-gemini-3.8-flash', 'low'), 'gemini-3.8-flash-low')
    assert.equal(antigravityCliModelId('antigravity-gemini-3.8-flash', 'high'), 'gemini-3.8-flash-high')
    assert.equal(antigravityCliModelId('antigravity-gemini-3.8-flash', 'xhigh'), 'gemini-3.8-flash-medium')
    assert.equal(antigravityCliModelId('antigravity-gemini-3.8-flash', undefined), 'gemini-3.8-flash-medium')
    assert.equal(antigravityCliModelId('antigravity-claude-sonnet-5.5', 'high'), 'claude-sonnet-5-5-high')
    assert.equal(antigravityCliModelId('antigravity-claude-opus-5.5', undefined), 'claude-opus-5-5-medium')
    assert.equal(antigravityCliModelId('antigravity-gpt-oss-120b', 'low'), 'gpt-oss-120b-medium')
    assert.equal(antigravityCliModelId('gemini-3.8-flash-high', 'high'), undefined)
    assert.equal(antigravityCliModelId(undefined, 'high'), undefined)
    assert.deepEqual(modelReasoningPolicy('antigravity-gemini-3.8-flash').supported, ['low', 'medium', 'high'])
    assert.deepEqual(modelReasoningPolicy('antigravity-claude-sonnet-5.5').supported, ['low', 'medium', 'high'])
  })

  test('relay allowlist is the route model CLI ids plus the title-generation model', () => {
    assert.deepEqual(antigravityAllowedUpstreamModels('antigravity-gemini-3.8-flash'), [
      'gemini-3.8-flash-low',
      'gemini-3.8-flash-medium',
      'gemini-3.8-flash-high',
      'gemini-3.5-flash-lite',
    ])
    assert.deepEqual(antigravityAllowedUpstreamModels('antigravity-claude-opus-5.5'), [
      'claude-opus-5-5-low',
      'claude-opus-5-5-medium',
      'claude-opus-5-5-high',
      'gemini-3.5-flash-lite',
    ])
    assert.deepEqual(antigravityAllowedUpstreamModels('antigravity-gemini-3.1-pro'), [])
  })
})


describe('Gemini 4 Argon account-verified CLI model authority (OCV5-517)', () => {
  test('all three choices map to the exact CLI id and retain the explicit medium default', () => {
    for (const effort of ['low','medium','high']) {
      assert.equal(antigravityCliModelId('antigravity-gemini-4-argon',effort),`gemini-4-argon-${effort}`)
    }
    assert.equal(antigravityCliModelId('antigravity-gemini-4-argon',undefined),'gemini-4-argon-medium')
    assert.deepEqual(modelReasoningPolicy('antigravity-gemini-4-argon').supported,['low','medium','high'])
    assert.deepEqual(antigravityAllowedUpstreamModels('antigravity-gemini-4-argon'),[
      'gemini-4-argon-low','gemini-4-argon-medium','gemini-4-argon-high','gemini-3.5-flash-lite',
    ])
    assert.equal(isAntigravityEngineModel('gemini-4-argon-medium'),false)
  })
})

describe('Gemini 4 Carbon account-verified CLI model authority (OCV5-757)', () => {
  test('all three choices map to the exact CLI id and the relay never admits Argon ids for a Carbon route', () => {
    for (const effort of ['low','medium','high']) {
      assert.equal(antigravityCliModelId('antigravity-gemini-4-carbon',effort),`gemini-4-carbon-${effort}`)
    }
    assert.equal(antigravityCliModelId('antigravity-gemini-4-carbon',undefined),'gemini-4-carbon-medium')
    assert.deepEqual(modelReasoningPolicy('antigravity-gemini-4-carbon').supported,['low','medium','high'])
    assert.deepEqual(antigravityAllowedUpstreamModels('antigravity-gemini-4-carbon'),[
      'gemini-4-carbon-low','gemini-4-carbon-medium','gemini-4-carbon-high','gemini-3.5-flash-lite',
    ])
    assert.equal(antigravityAllowedUpstreamModels('antigravity-gemini-4-argon').some((m) => m.includes('carbon')),false)
    assert.equal(isAntigravityEngineModel('gemini-4-carbon-medium'),false)
  })
})

describe('Gemini 4 Hydrogen account-verified CLI model authority (OCV5-768)', () => {
  test('all four choices map to the exact CLI id with explicit high default and cross-family isolation', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh']) {
      assert.equal(antigravityCliModelId('antigravity-gemini-4-hydrogen', effort), `gemini-4-hydrogen-${effort}`)
    }
    assert.equal(antigravityCliModelId('antigravity-gemini-4-hydrogen', undefined), 'gemini-4-hydrogen-high')
    assert.equal(antigravityCliModelId('antigravity-gemini-4-hydrogen', 'max'), 'gemini-4-hydrogen-high')
    assert.deepEqual(modelReasoningPolicy('antigravity-gemini-4-hydrogen').supported, ['low', 'medium', 'high', 'xhigh'])
    assert.deepEqual(antigravityAllowedUpstreamModels('antigravity-gemini-4-hydrogen'), [
      'gemini-4-hydrogen-low',
      'gemini-4-hydrogen-medium',
      'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-xhigh',
      'gemini-3.5-flash-lite',
    ])
    assert.equal(antigravityAllowedUpstreamModels('antigravity-gemini-4-carbon').some((m) => m.includes('hydrogen')), false)
    assert.equal(antigravityAllowedUpstreamModels('antigravity-gemini-4-argon').some((m) => m.includes('hydrogen')), false)
    assert.equal(isAntigravityEngineModel('antigravity-gemini-4-hydrogen'), true)
    assert.equal(isAntigravityEngineModel('gemini-4-hydrogen-high'), false)
  })
})

describe('Orchestrator Carbon account-verified CLI model authority (OCV5-769 / OCV5-783)', () => {
  test('fixed default maps to gemini-pro-orchestrator, allows gemini-flash-worker-agy on relay only, and preserves cross-family isolation', () => {
    assert.equal(antigravityCliModelId('antigravity-orchestrator-carbon', undefined), 'gemini-pro-orchestrator')
    assert.equal(antigravityCliModelId('antigravity-orchestrator-carbon', 'high'), 'gemini-pro-orchestrator')
    assert.deepEqual(modelReasoningPolicy('antigravity-orchestrator-carbon').supported, [])
    assert.deepEqual(antigravityDirectoryUpstreamModels('antigravity-orchestrator-carbon'), [
      'gemini-pro-orchestrator',
    ])
    assert.deepEqual(antigravityAllowedUpstreamModels('antigravity-orchestrator-carbon'), [
      'gemini-pro-orchestrator',
      'gemini-flash-worker-agy',
      'gemini-3.5-flash-lite',
    ])
    assert.equal(antigravityAllowedUpstreamModels('antigravity-gemini-4-carbon').some((m) => m.includes('orchestrator') || m.includes('worker-agy')), false)
    assert.equal(antigravityAllowedUpstreamModels('antigravity-gemini-4-hydrogen').some((m) => m.includes('orchestrator') || m.includes('worker-agy')), false)
    assert.equal(isAntigravityEngineModel('antigravity-orchestrator-carbon'), true)
    assert.equal(isAntigravityEngineModel('gemini-pro-orchestrator'), false)
    assert.equal(isAntigravityEngineModel('gemini-flash-worker-agy'), false)
  })
})

describe('Gemini 4 Neon account-verified CLI model authority (OCV5-803)', () => {
  test('all four choices map to the exact CLI id with explicit high default and cross-family isolation', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh']) {
      assert.equal(antigravityCliModelId('antigravity-gemini-4-neon', effort), `gemini-4-neon-${effort}`)
    }
    assert.equal(antigravityCliModelId('antigravity-gemini-4-neon', undefined), 'gemini-4-neon-high')
    assert.equal(antigravityCliModelId('antigravity-gemini-4-neon', 'max'), 'gemini-4-neon-high')
    assert.deepEqual(modelReasoningPolicy('antigravity-gemini-4-neon').supported, ['low', 'medium', 'high', 'xhigh'])
    assert.deepEqual(antigravityDirectoryUpstreamModels('antigravity-gemini-4-neon'), [
      'gemini-4-neon-low',
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
    ])
    assert.deepEqual(antigravityAllowedUpstreamModels('antigravity-gemini-4-neon'), [
      'gemini-4-neon-low',
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'gemini-3.5-flash-lite',
    ])
    const neonAllow = antigravityAllowedUpstreamModels('antigravity-gemini-4-neon')
    assert.equal(neonAllow.some((m) => m.includes('orchestrator') || m.includes('worker-agy') || m.includes('carbon') || m.includes('hydrogen')), false)
    assert.equal(antigravityAllowedUpstreamModels('antigravity-gemini-4-carbon').some((m) => m.includes('neon')), false)
    assert.equal(antigravityAllowedUpstreamModels('antigravity-gemini-4-hydrogen').some((m) => m.includes('neon')), false)
    assert.equal(isAntigravityEngineModel('antigravity-gemini-4-neon'), true)
    assert.equal(isAntigravityEngineModel('gemini-4-neon-high'), false)
  })
})

test('OCV5-1385: Gemini Helium has four exact CLI ids and an isolated remote twin', () => {
  const local = 'antigravity-gemini-helium'
  const remote = `${local}-remote`
  const efforts = ['low', 'medium', 'high', 'xhigh']
  const upstream = efforts.map((level) => `gemini-helium-${level}`)
  assert.equal(isAntigravityEngineModel(local), true)
  assert.equal(isAntigravityEngineModel(remote), false)
  assert.equal(antigravityCliModelId(remote, 'high'), undefined)
  assert.deepEqual(modelReasoningPolicy(local).supported, efforts)
  assert.deepEqual(modelReasoningPolicy(remote).supported, efforts)
  for (const effort of efforts) {
    const cliId = `gemini-helium-${effort}`
    assert.equal(antigravityCliModelId(local, effort), cliId)
    assert.equal(antigravityCanonicalModelForUpstream(cliId), local)
  }
  assert.equal(antigravityCliModelId(local, undefined), 'gemini-helium-high')
  assert.equal(antigravityCliModelId(local, 'max'), 'gemini-helium-high')
  assert.deepEqual(antigravityDirectoryUpstreamModels(local), upstream)
  assert.deepEqual(antigravityAllowedUpstreamModels(local), [...upstream, 'gemini-3.5-flash-lite'])
  assert.equal(antigravityAllowedUpstreamModels('antigravity-gemini-4-neon').includes('gemini-helium-high'), false)
  assert.equal(antigravityCanonicalModelForUpstream('gemini-4-helium-high'), null)
})

describe('Orchestrator Neon account-verified CLI model authority (OCV5-803)', () => {
  test('fixed default maps to gemini-pro-orchestrator-neon, allows gemini-flash-worker-agy on relay only, and isolates Carbon orchestrator', () => {
    assert.equal(antigravityCliModelId('antigravity-orchestrator-neon', undefined), 'gemini-pro-orchestrator-neon')
    assert.equal(antigravityCliModelId('antigravity-orchestrator-neon', 'high'), 'gemini-pro-orchestrator-neon')
    assert.deepEqual(modelReasoningPolicy('antigravity-orchestrator-neon').supported, [])
    assert.deepEqual(antigravityDirectoryUpstreamModels('antigravity-orchestrator-neon'), [
      'gemini-pro-orchestrator-neon',
    ])
    assert.deepEqual(antigravityAllowedUpstreamModels('antigravity-orchestrator-neon'), [
      'gemini-pro-orchestrator-neon',
      'gemini-flash-worker-agy',
      'gemini-3.5-flash-lite',
    ])
    assert.equal(antigravityAllowedUpstreamModels('antigravity-orchestrator-neon').includes('gemini-pro-orchestrator'), false)
    assert.equal(antigravityAllowedUpstreamModels('antigravity-orchestrator-carbon').includes('gemini-pro-orchestrator-neon'), false)
    assert.equal(isAntigravityEngineModel('antigravity-orchestrator-neon'), true)
    assert.equal(isAntigravityEngineModel('gemini-pro-orchestrator-neon'), false)
  })
})

describe('OCV5-879: Antigravity swarm upstream reverse-mapping and allowlist union', () => {
  test('antigravityCanonicalModelForUpstream maps every built-in CLI id uniquely and excludes aux/worker/unknown', () => {
    assert.equal(antigravityCanonicalModelForUpstream('gemini-4-neon-xhigh'), 'antigravity-gemini-4-neon')
    assert.equal(antigravityCanonicalModelForUpstream('gemini-4-carbon-low'), 'antigravity-gemini-4-carbon')
    assert.equal(antigravityCanonicalModelForUpstream('gemini-4-hydrogen-medium'), 'antigravity-gemini-4-hydrogen')
    assert.equal(antigravityCanonicalModelForUpstream('gemini-pro-orchestrator'), 'antigravity-orchestrator-carbon')
    assert.equal(antigravityCanonicalModelForUpstream('gemini-pro-orchestrator-neon'), 'antigravity-orchestrator-neon')
    assert.equal(antigravityCanonicalModelForUpstream('claude-opus-5-5-high'), 'antigravity-claude-opus-5.5')
    assert.equal(antigravityCanonicalModelForUpstream('claude-sonnet-5-5-medium'), 'antigravity-claude-sonnet-5.5')
    assert.equal(antigravityCanonicalModelForUpstream('gpt-oss-120b-medium'), 'antigravity-gpt-oss-120b')
    assert.equal(antigravityCanonicalModelForUpstream('gemini-3.5-flash-lite'), null)
    assert.equal(antigravityCanonicalModelForUpstream('gemini-flash-worker-agy'), null)
    assert.equal(antigravityCanonicalModelForUpstream('gpt-6.2-astra'), null)
    assert.equal(antigravityCanonicalModelForUpstream(undefined), null)
  })

  test('antigravitySwarmAllowedUpstreamModels preserves strict isolation without extras, unions non-orchestrator models, and blocks ambiguous orchestrator extra members', () => {
    assert.equal(isAntigravitySwarmMemberModel('antigravity-gemini-4-neon'), true)
    assert.equal(isAntigravitySwarmMemberModel('antigravity-claude-opus-5.5'), true)
    assert.equal(isAntigravitySwarmMemberModel('antigravity-orchestrator-carbon'), false)
    assert.equal(isAntigravitySwarmMemberModel('antigravity-orchestrator-neon'), false)
    assert.equal(isAntigravitySwarmMemberModel('gpt-6.2-astra'), false)

    assert.deepEqual(
      antigravitySwarmAllowedUpstreamModels('antigravity-gemini-4-hydrogen'),
      antigravityAllowedUpstreamModels('antigravity-gemini-4-hydrogen'),
    )
    // Non-orchestrator primary: orchestrator extras are excluded so gemini-flash-worker-agy is never admitted ambiguously
    const union = antigravitySwarmAllowedUpstreamModels('antigravity-gemini-4-hydrogen', [
      'antigravity-gemini-4-neon',
      'antigravity-orchestrator-carbon', // excluded
      'gpt-6.2-astra', // ignored
    ])
    assert.ok(union.includes('gemini-4-hydrogen-high'))
    assert.ok(union.includes('gemini-4-neon-xhigh'))
    assert.equal(union.includes('gemini-pro-orchestrator'), false)
    assert.equal(union.includes('gemini-flash-worker-agy'), false)
    assert.ok(union.includes('gemini-3.5-flash-lite'))
    assert.equal(union.includes('claude-opus-5-5-high'), false)
    assert.equal(union.includes('gpt-6.2-astra'), false)

    // Orchestrator primary keeps its own worker uniquely while admitting standard non-orchestrator members (never the sibling orchestrator)
    const orchUnion = antigravitySwarmAllowedUpstreamModels('antigravity-orchestrator-carbon', [
      'antigravity-gemini-4-neon',
      'antigravity-orchestrator-neon', // excluded
    ])
    assert.ok(orchUnion.includes('gemini-pro-orchestrator'))
    assert.ok(orchUnion.includes('gemini-flash-worker-agy'))
    assert.ok(orchUnion.includes('gemini-4-neon-xhigh'))
    assert.equal(orchUnion.includes('gemini-pro-orchestrator-neon'), false)
  })
})

describe('Pi engine model authority', () => {
  test('pins four Google AI Ultra models, transport mappings, 500k context, and reasoning policies', () => {
    assert.deepEqual(PI_ENGINE_MODEL_IDS, [
      'pi-gemini-4-neon',
      'pi-gemini-4-carbon',
      'pi-gemini-4-hydrogen',
      'pi-gemini-3.5-flash-lite',
    ])
    assert.equal(DEFAULT_PI_ENGINE_MODEL, 'pi-gemini-4-neon')
    const specs: readonly PiEngineModelSpec[] = PI_ENGINE_MODELS
    assert.equal(specs.length, 4)

    for (const spec of specs) {
      assert.equal(spec.providerId, 'google-ai-ultra')
      assert.equal(spec.contextWindow, 500_000)
      assert.equal(spec.supportsVision, true)
      assert.equal(isPiEngineModel(spec.id), true)
      assert.equal(piTransportModelId(spec.id), spec.upstreamModelId)
      assert.equal(piTransportProviderId(spec.id), 'google-ai-ultra')
    }

    assert.equal(piTransportProviderId(), 'google-ai-ultra')
    assert.equal(piTransportModelId('pi-gemini-4-neon'), 'gemini-4-neon')
    assert.equal(piTransportModelId('pi-gemini-4-carbon'), 'gemini-4-carbon')
    assert.equal(piTransportModelId('pi-gemini-4-hydrogen'), 'gemini-4-hydrogen')
    assert.equal(piTransportModelId('pi-gemini-3.5-flash-lite'), 'gemini-3.5-flash-lite')
    assert.equal(piTransportModelId('gemini-4-neon'), 'gemini-4-neon')

    const knownId: PiEngineModelId = 'pi-gemini-4-neon'
    assert.equal(isPiEngineModel(knownId), true)
    assert.equal(isPiEngineModel('gemini-4-neon'), false)
    assert.equal(isPiEngineModel('antigravity-gemini-4-neon'), false)
    assert.equal(isPiEngineModel(null), false)
    assert.equal(isPiEngineModel(undefined), false)

    assert.deepEqual(modelReasoningPolicy('pi-gemini-4-neon'), {
      supported: ['low', 'medium', 'high', 'xhigh'],
      codexModelDefault: null,
    })
    assert.deepEqual(modelReasoningPolicy('pi-gemini-4-carbon'), {
      supported: ['low', 'medium', 'high'],
      codexModelDefault: null,
    })
    assert.deepEqual(modelReasoningPolicy('pi-gemini-4-hydrogen'), {
      supported: ['low', 'medium', 'high', 'xhigh'],
      codexModelDefault: null,
    })
    assert.deepEqual(modelReasoningPolicy('pi-gemini-3.5-flash-lite'), {
      supported: ['low', 'medium', 'high'],
      codexModelDefault: null,
    })
  })
})

function findDuplicateIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const duplicates: string[] = []
  for (const id of ids) {
    if (seen.has(id)) duplicates.push(id)
    else seen.add(id)
  }
  return duplicates
}

describe('OCV5-928: global model ID uniqueness across all exported engine model lists', () => {
  test('every exported model list and ID array has zero duplicate IDs, and engine canonical IDs are globally disjoint', () => {
    const namedLists: Array<[string, readonly string[]]> = [
      ['CURSOR_ENGINE_MODEL_IDS', CURSOR_ENGINE_MODEL_IDS],
      ['CURSOR_ENGINE_MODELS', CURSOR_ENGINE_MODELS.map((m) => m.id)],
      ['CODEX_ENGINE_MODEL_IDS', CODEX_ENGINE_MODEL_IDS],
      ['CODEX_ENGINE_MODELS', CODEX_ENGINE_MODELS.map((m) => m.id)],
      ['GROK_ENGINE_MODEL_IDS', GROK_ENGINE_MODEL_IDS],
      ['GROK_ENGINE_MODELS', GROK_ENGINE_MODELS.map((m) => m.id)],
      ['ZCODE_ENGINE_MODEL_IDS', ZCODE_ENGINE_MODEL_IDS],
      ['ZCODE_ENGINE_MODELS', ZCODE_ENGINE_MODELS.map((m) => m.id)],
      ['ZCODE_TRANSPORT_CANONICAL_IDS', ZCODE_TRANSPORT_CANONICAL_IDS],
      ['ANTIGRAVITY_ENGINE_MODEL_IDS', ANTIGRAVITY_ENGINE_MODEL_IDS],
      ['ANTIGRAVITY_ENGINE_MODELS', ANTIGRAVITY_ENGINE_MODELS.map((m) => m.id)],
      ['PI_ENGINE_MODEL_IDS', PI_ENGINE_MODEL_IDS],
      ['PI_ENGINE_MODELS', PI_ENGINE_MODELS.map((m) => m.id)],
      ['CONTEXT_TIER_FAMILIES.family', CONTEXT_TIER_FAMILIES.map((f) => f.family)],
      ['CONTEXT_TIER_FAMILIES.standardId', CONTEXT_TIER_FAMILIES.map((f) => f.standardId)],
      ['CONTEXT_TIER_FAMILIES.longId', CONTEXT_TIER_FAMILIES.map((f) => f.longId)],
    ]
    for (const [label, ids] of namedLists) {
      assert.deepEqual(findDuplicateIds(ids), [], `${label} must not contain duplicate IDs`)
    }

    assert.equal(
      CURSOR_ENGINE_MODELS.filter((m) => m.family === 'opus-4.8').length,
      10,
      'cursor-opus-4.8-* must declare exactly 10 effort/fast variants without duplicates',
    )

    const allEngineIds = [
      ...CODEX_ENGINE_MODEL_IDS,
      ...GROK_ENGINE_MODEL_IDS,
      ...ZCODE_ENGINE_MODEL_IDS,
      ...ANTIGRAVITY_ENGINE_MODEL_IDS,
      ...PI_ENGINE_MODEL_IDS,
      ...CURSOR_ENGINE_MODEL_IDS,
    ]
    assert.deepEqual(
      findDuplicateIds(allEngineIds),
      [],
      'canonical model IDs must be globally unique across all engines',
    )
  })
})
