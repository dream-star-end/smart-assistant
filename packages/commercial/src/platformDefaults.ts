// 平台全局默认模型 —— master 侧单一权威常量(零依赖 leaf 模块)。
//
// **2026-09-04 改为 deepseek-v4-flash(opencodego)。** 30d 生产:量最大、最便宜、稳定
// (err 0.13%, avg 3.0 积分, p50 首字 14s)。只作为无 user_preferences.default_model 时的回落;
// 已选过模型的用户不受影响。2026-10-20 Z.AI 线路不可用:隐藏审查员改钉 deepseek-v4-flash(opencodego,先 Go 后官方)。
// ⚠️ 长 turn 仍须在每次默认切换发布中做真实工具循环与计费 smoke。
//
// ⚠️ 权威归属(模型权威批次 §5,2026-07-12 起)：
//   - 容器侧 seed agent 的执行三元组(model/provider/runnerKind)权威 = bundle 内的
//     agent-sandbox/platform-runtime/seed/platform-seed.yaml **声明**(schema v2)。entrypoint 已
//     删除本地 COMMERCIAL_DEFAULT_MODEL/PROVIDER 等常量，不再与本文件双端硬编码。
//   - **阶段 A(当前)**：本文件常量仍是 master 侧判定源，且**必须与 yaml 声明字面相等** ——
//     一致性锚测试 __tests__/runtimeEntrypointPolicy.test.ts 锁死；改这里的值必须同步改
//     platform-seed.yaml(main / hidden-reviewer 两处)，否则测试红。
//   - **阶段 B(flag OC_SEED_AUTHORITY_BY_REV=1)**：master 改为按容器 label 上的 bundle_rev 读
//     该 rev 的 seed 声明(ws/seedDeclarationLoader.ts)，本文件常量退化为 flag 未开时的回落路径
//     与一致性锚的对照值。届时“改模型”只需改 yaml 一处 + 走 bundle 滚动。

export const PLATFORM_DEFAULT_MODEL = "deepseek-v4-flash";
export const PLATFORM_DEFAULT_PROVIDER = "opencodego";
// 团队模式隐藏审查员的 master 侧常量；与 platform-seed.yaml 的 hidden-reviewer 声明一致性
// 同样由 runtimeEntrypointPolicy.test.ts 的一致性锚守护。
export const PLATFORM_HIDDEN_REVIEWER_MODEL = "deepseek-v4-flash";
export const PLATFORM_HIDDEN_REVIEWER_PROVIDER = "opencodego";

/** Team leader rollout compatibility only. Authorization must still approve this model. */
export const LEGACY_TEAM_LEADER_FALLBACK_MODEL = "gpt-6-astra";

// Hosted sites have their own default and output policy, independent of the main chat model.
// These are fallback limits, not a routing allowlist. Go and Box own their registered caps.
const VISITOR_DEEPSEEK_FLASH = "deepseek-v4-flash";
export const DEFAULT_VISITOR_AI_MODEL = VISITOR_DEEPSEEK_FLASH;

export interface VisitorAiOutputLimit {
  readonly maxOutput: number;
  /** Input and output must fit in this shared window. */
  readonly contextBound?: boolean;
}

const deepseekFlashOutput = { maxOutput: 384_000 } as const;
const miniMaxM4Output = { maxOutput: 262_144 } as const;
type VisitorAiFamilies = readonly (readonly [readonly string[], VisitorAiOutputLimit])[];

export const VISITOR_AI_EXACT_OUTPUT: Readonly<Record<string, VisitorAiOutputLimit>> = {
  "deepseek-chat": { maxOutput: 8_192 },
  "deepseek-reasoner": { maxOutput: 65_536 },
  "deepseek-flash": deepseekFlashOutput,
  "kimi-k2.7-code": { maxOutput: 32_768 },
  "kimi-k2.5": { maxOutput: 65_536 },
  "k3-256k": { maxOutput: 262_144, contextBound: true },
  "minimax-m4": miniMaxM4Output,
  "oc-catalog-canary-glm52": { maxOutput: 131_072 },
};

// First match wins within each list. Keep the narrower family before its parent.
export const VISITOR_AI_PREFIX_OUTPUT: VisitorAiFamilies = [
  [[VISITOR_DEEPSEEK_FLASH, "deepseek-v4.1-flash", "deepseek-v4-pro"], deepseekFlashOutput],
  [["kimi-k2.6"], { maxOutput: 65_536 }],
  [["kimi-k3", "k3.1-pro"], { maxOutput: 1_048_576, contextBound: true }],
  [["minimax-m4-"], miniMaxM4Output],
  [["minimax-m3.1-flash"], { maxOutput: 524_288 }],
  [["minimax-m3", "minimax-m2", "glm-5", "qwen3.8-max", "qwen3.8-flash"], { maxOutput: 131_072 }],
  [["qwen3.7-plus", "qwen3.7-max", "gemini-4-", "gemini-3"], { maxOutput: 65_536 }],
  [["box-api-claude-", "box-claude-", "box-gpt-"], { maxOutput: 128_000 }],
  [["gpt-6", "gpt-5", "opencode-grok-", "grok-"], { maxOutput: 128_000 }],
];

export const VISITOR_AI_SUBSTRING_OUTPUT: VisitorAiFamilies = [
  [["claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8", "claude-sonnet-4-6",
    "claude-haiku-5-5", "claude-opus-5", "claude-sonnet-5"], { maxOutput: 128_000 }],
  [["claude-opus-4-5", "claude-sonnet-4-5", "claude-haiku-4-5", "claude-3-7-sonnet",
    "claude-sonnet-4"], { maxOutput: 64_000 }],
  [["claude-opus-4"], { maxOutput: 32_000 }],
  [["claude-3-5-sonnet", "claude-3-5-haiku", "claude-3-sonnet"], { maxOutput: 8_192 }],
  [["claude-3-opus", "claude-3-haiku"], { maxOutput: 4_096 }],
];

// Desktop Pilot only: default and opt-in decisions; never override chat or Media Studio.
export const PILOT_DECISION_MODEL = "gpt-6.3-astra";
export const PILOT_HELIUM_MODEL = "antigravity-gemini-helium";
export const PILOT_LIVE_MODEL = "gpt-live-transcribe";

// Opt-in background memory consolidation, independent of chat and Desktop Pilot.
export const AUTO_DREAM_GEMINI_TARGETS = {
  organize: { model: "antigravity-gemini-helium", effort: "medium" },
  synthesize: { model: "antigravity-gemini-4-neon", effort: "high" },
  resolve: { model: "antigravity-gemini-4-carbon", effort: "high" },
} as const;

// Media Studio only: fixed synthesis models, not reasoning or chat fallbacks.
export const STUDIO_OPENAI_SPEECH_MODEL = "gpt-4o-mini-tts";
export const STUDIO_GOOGLE_AUDIO_MODELS = {
  music: "lyria-3.5",
  speech: "gemini-3.8-flash-tts",
} as const;

export const REMOTE_BRAIN_ENGINE_GROK_BUILD = "grok-build" as const;
export const REMOTE_BRAIN_ENGINES = [
  "cc",
  "codex",
  "antigravity",
  REMOTE_BRAIN_ENGINE_GROK_BUILD,
] as const;

export const ANTIGRAVITY_AUX_PRICING_KEYS = [
  "antigravity-gemini-3.5-flash-lite",
  "gemini-3.5-flash-lite",
] as const;

export const ANTIGRAVITY_ORCHESTRATOR_AUX_UPSTREAM_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash-extra-low",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash-lite",
  "gemini-flash-lite-latest",
] as const;

export const ANTIGRAVITY_ORCHESTRATOR_CANONICAL_AUX_MODEL = "gemini-3.5-flash-lite" as const;

export const ANTIGRAVITY_ORCHESTRATOR_EXTRA_AUX_ALIASES = [
  "gemini-3.5-flash-extra-low",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash-lite",
  "gemini-flash-lite-latest",
] as const;

export const ANTIGRAVITY_ORCHESTRATOR_CLAUDE_LEGACY_ALIAS = "claude-sonnet-4-6" as const;
export const ANTIGRAVITY_ORCHESTRATOR_CLAUDE_CANONICAL = "claude-sonnet-5-5-medium" as const;

/** CLI 1.5.29 tiered subagent aliases mapped to canonical catalog upstream IDs for settlement. */
export const ANTIGRAVITY_ORCHESTRATOR_TIERED_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  "gemini-4-hydrogen-tiered-high": "gemini-4-hydrogen-high",
  "gemini-helium-tiered-xhigh": "gemini-helium-xhigh",
});

export const ANTIGRAVITY_ORCHESTRATOR_SUBCALL_UPSTREAM_MODELS: readonly string[] = [
  "gemini-flash-worker-agy",
  "gemini-4-neon-low",
  "gemini-4-neon-medium",
  "gemini-4-neon-high",
  "gemini-4-neon-xhigh",
  "gemini-4-carbon-low",
  "gemini-4-carbon-medium",
  "gemini-4-carbon-high",
  "gemini-helium-low",
  "gemini-helium-medium",
  "gemini-helium-high",
  "gemini-helium-xhigh",
  "gemini-4-hydrogen-low",
  "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-high",
  "gemini-4-hydrogen-xhigh",
  ...Object.keys(ANTIGRAVITY_ORCHESTRATOR_TIERED_ALIASES),
  "gemini-3.8-flash-low",
  "gemini-3.8-flash-medium",
  "gemini-3.8-flash-high",
  "claude-sonnet-5-5-low",
  "claude-sonnet-5-5-medium",
  "claude-sonnet-5-5-high",
  ANTIGRAVITY_ORCHESTRATOR_CLAUDE_LEGACY_ALIAS,
  ...ANTIGRAVITY_ORCHESTRATOR_AUX_UPSTREAM_MODELS,
];

/**
 * 已知的 canonical model_id 列表(DB `model_pricing.model_id` 取值集合的全集 +
 * 未来可能开放的同系模型)。顺序很重要:更具体版本必须在更通用前缀前面,
 * 否则 `claude-opus-4-7` 会被 `claude-opus-4` 抢先匹配。
 *
 * 这里只覆盖"Anthropic firstParty 带日期 alias → canonical 短名"的归一化,
 * 不是通用模型别名系统;未来如需更复杂的别名映射,请专门设计而不是塞进这里。
 */
export const ANTHROPIC_PRICING_MODEL_IDS = [
  "claude-opus-4-7",
  "claude-opus-4-6",
  "claude-opus-4-5",
  "claude-opus-4-1",
  "claude-opus-4",
  "claude-sonnet-4-6",
  "claude-sonnet-4-5",
  "claude-sonnet-4",
  "claude-haiku-4-5",
] as const;

// Shared platform baseline — additions require a matching shipped skill and baseline verification.
/** CCB 平台基线目录的默认宿主路径 */
export const DEFAULT_V3_CCB_BASELINE_DIR =
  "/opt/openclaude/openclaude/packages/commercial/agent-sandbox/ccb-baseline";

/** Keep in lock-step with EXPECTED_SKILLS in scripts/v5-baseline-security.sh. */
export const V3_CCB_BASELINE_SKILL_NAMES = [
  "memory-management", "platform-capabilities",
  "scheduled-tasks", "wechat-notify", "web-context",
  "browser", "document-writing", "minimax-media",
  "muse-media", "flow-media", "media-studio", "media-studio-editing", "market", "oc-lit",
  "oc-cite", "oc-ingest", "oc-litrag",
  "research-report", "scientific-writing", "scientific-figures",
  "research-slides", "research-tournament", "multi-model-review",
  "research-experiment-loop", "research-writing-style", "office-spreadsheet",
  "office-pdf", "office-suite", "coding-suite",
  "cursor-cli", "skill-authoring", "app-connectors",
  "connector-authoring", "manage-taskboard", "ssh",
  "ths", "blog-writer", "site-publishing", "site-design-craft", "scientific-deep-audit",
  "platform-guide", "intelligent-ui", "openui",
] as const;
