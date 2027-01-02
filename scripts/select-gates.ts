#!/usr/bin/env tsx
/**
 * select-gates.ts — 本地快车道 `check:v5:fast` 的「路径 → 门」映射。
 *
 * 这不是 CI 权威。CI 与 `npm run check:v5` 的完整门清单由
 * `scripts/check-ci-parity.ts` 双向核对。本文件只回答:「这一组改动在本地
 * 预检时该跑哪些门」,好把「改一行也要串行 15 分钟」压成「只跑被触及的门,
 * 且独立门并行」。
 *
 * 映射依据(写在每条 RULE 的 comment 里,改映射时一起改):
 *   1. 包内单测脚本与目录一一对应(`test:gateway` ↔ `packages/gateway`)。
 *   2. `packages/protocol` 是 gateway↔web-react↔容器的帧/错误码单一权威,
 *      改它等于改跨包契约 → 退化为近全量(这是快车道的显式逃生口)。
 *   3. commercial unit / integ 共用 `scripts/test-mutex.sh commercial` 锁;
 *      调度器必须把带这把锁的门串行,绝不能自己制造锁竞争。
 *   4. 纯文案 / 普通 markdown 不进质量门;`docs/V5_CI.md` 与教程资产除外。
 *   5. 最容易失败、最便宜的门(lint / ci-parity / 单包 typecheck)标 cheap,
 *      昂贵 integ 标 very-expensive,runner 按 cost 分波,避免 14 分钟后才炸。
 */

export type GateCost = "cheap" | "medium" | "expensive" | "very-expensive";
export type GateLock = "commercial" | null;

export type GateId =
  | "check:ci-parity"
  | "check:v5:incidents"
  | "check:v5:e2e-selectors"
  | "check:tutorials"
  | "check:docs-links"
  | "check:ui-gates"
  | "check:no-weak-downgrade"
  | "check:route-sync"
  | "check:monotonic-baselines"
  | "check:changelog-guard"
  | "check:feature-flags-ttl"
  | "check:pg-migration-safety"
  | "check:ddl-audit:premerge"
  | "check:rest-contract"
  | "check:context:static"
  | "check:governance:fast"
  | "lint:scheduler-wiring"
  | "lint:agent-containers-sql"
  | "lint:integ-tiers"
  | "typecheck"
  | "test:v5:ops"
  | "test:protocol"
  | "test:client-core"
  | "test:cli"
  | "build:node-agent"
  | "test:node-agent"
  | "test:desktop:conformance"
  | "test:mobile:conformance"
  | "check:mobile"
  | "typecheck:mobile"
  | "test:kernel"
  | "test:channels"
  | "test:gateway"
  | "test:mcp-memory"
  | "test:storage"
  | "test:web-react"
  | "test:browser"
  | "test:commercial:unit:gate"
  | "test:commercial:integ:shard";

export interface GateMeta {
  id: GateId;
  /** Host adapters have independent package.json scripts outside the root workspaces. */
  npmPrefix?: "apps/mobile" | "apps/desktop";
  npmScript: GateId | "check" | "test:conformance";
  npmArgs?: string[];
  /** 基线敏感门禁: run-v5-fast 需把自身的 `--base <ref>` 透传给脚本 */
  passBaseFlag?: boolean;
  cost: GateCost;
  lock: GateLock;
}

/** 本地快车道可选门清单(含按包、宿主和治理职责的检查),按 cost 组织便于打印「跳过了哪些」。 */
export const ALL_GATES: GateMeta[] = [
  { id: "check:ci-parity", npmScript: "check:ci-parity", cost: "cheap", lock: null },
  { id: "check:v5:incidents", npmScript: "check:v5:incidents", cost: "cheap", lock: null },
  { id: "check:v5:e2e-selectors", npmScript: "check:v5:e2e-selectors", cost: "cheap", lock: null },
  { id: "check:tutorials", npmScript: "check:tutorials", cost: "cheap", lock: null },
  { id: "check:docs-links", npmScript: "check:docs-links", cost: "cheap", lock: null },
  { id: "check:ui-gates", npmScript: "check:ui-gates", cost: "cheap", lock: null },
  { id: "check:no-weak-downgrade", npmScript: "check:no-weak-downgrade", cost: "cheap", lock: null },
  { id: "check:route-sync", npmScript: "check:route-sync", cost: "cheap", lock: null },
  { id: "check:monotonic-baselines", npmScript: "check:monotonic-baselines", passBaseFlag: true, cost: "cheap", lock: null },
  { id: "check:changelog-guard", npmScript: "check:changelog-guard", passBaseFlag: true, cost: "cheap", lock: null },
  { id: "check:feature-flags-ttl", npmScript: "check:feature-flags-ttl", cost: "cheap", lock: null },
  {
    id: "check:pg-migration-safety",
    npmScript: "check:pg-migration-safety",
    npmArgs: ["--no-squawk"],
    passBaseFlag: true,
    cost: "cheap",
    lock: null,
  },
  {
    id: "check:ddl-audit:premerge",
    npmScript: "check:ddl-audit:premerge",
    passBaseFlag: true,
    cost: "cheap",
    lock: null,
  },
  { id: "check:rest-contract", npmScript: "check:rest-contract", passBaseFlag: true, cost: "cheap", lock: null },
  { id: "check:context:static", npmScript: "check:context:static", cost: "cheap", lock: null },
  { id: "check:governance:fast", npmScript: "check:governance:fast", cost: "cheap", lock: null },
  { id: "lint:scheduler-wiring", npmScript: "lint:scheduler-wiring", cost: "cheap", lock: null },
  { id: "lint:agent-containers-sql", npmScript: "lint:agent-containers-sql", cost: "cheap", lock: null },
  { id: "lint:integ-tiers", npmScript: "lint:integ-tiers", cost: "cheap", lock: null },
  { id: "typecheck", npmScript: "typecheck", cost: "medium", lock: null },
  { id: "test:v5:ops", npmScript: "test:v5:ops", cost: "medium", lock: null },
  { id: "test:protocol", npmScript: "test:protocol", cost: "medium", lock: null },
  { id: "test:client-core", npmScript: "test:client-core", cost: "medium", lock: null },
  { id: "test:cli", npmScript: "test:cli", cost: "medium", lock: null },
  { id: "build:node-agent", npmScript: "build:node-agent", cost: "medium", lock: null },
  { id: "test:node-agent", npmScript: "test:node-agent", cost: "expensive", lock: null },
  { id: "test:desktop:conformance", npmPrefix: "apps/desktop", npmScript: "test:conformance", cost: "cheap", lock: null },
  { id: "test:mobile:conformance", npmPrefix: "apps/mobile", npmScript: "test:conformance", cost: "cheap", lock: null },
  { id: "check:mobile", npmPrefix: "apps/mobile", npmScript: "check", cost: "cheap", lock: null },
  { id: "typecheck:mobile", npmPrefix: "apps/mobile", npmScript: "typecheck", cost: "medium", lock: null },
  { id: "test:kernel", npmScript: "test:kernel", cost: "cheap", lock: null },
  { id: "test:channels", npmScript: "test:channels", cost: "medium", lock: null },
  { id: "test:gateway", npmScript: "test:gateway", cost: "medium", lock: null },
  { id: "test:mcp-memory", npmScript: "test:mcp-memory", cost: "medium", lock: null },
  { id: "test:storage", npmScript: "test:storage", cost: "medium", lock: null },
  { id: "test:web-react", npmScript: "test:web-react", cost: "medium", lock: null },
  { id: "test:browser", npmScript: "test:browser", cost: "expensive", lock: null },
  { id: "test:commercial:unit:gate", npmScript: "test:commercial:unit:gate", cost: "expensive", lock: "commercial" },
  {
    id: "test:commercial:integ:shard",
    npmScript: "test:commercial:integ:shard",
    npmArgs: ["pr"],
    cost: "very-expensive",
    lock: "commercial",
  },
];

export const ALL_GATE_IDS: GateId[] = ALL_GATES.map((g) => g.id);

/** tsc --build 工程图(根 tsconfig.json references)。web-react 不在图内,单独跑。 */
export const COMPOSITE_PROJECTS = [
  "packages/protocol",
  "packages/client-core",
  "packages/kernel",
  "packages/storage",
  "packages/plugin-sdk",
  "packages/mcp-memory",
  "packages/gateway",
  "packages/channels/wechat",
  "packages/commercial",
  "packages/cli",
] as const;

export type CompositeProject = (typeof COMPOSITE_PROJECTS)[number];

/**
 * 谁 typecheck 依赖于谁。改 A 时,除了 A 自己,还要建它的 dependents,
 * 否则「gateway 改了类型、commercial 没重编」会漏。
 * 依据:各包 tsconfig.json 的 references(2026-08 复核)。
 */
export const TYPECHECK_DEPENDENTS: Record<CompositeProject, CompositeProject[]> = {
  "packages/client-core": [],
  "packages/protocol": [
    "packages/client-core",
    "packages/plugin-sdk",
    "packages/gateway",
    "packages/channels/wechat",
    "packages/commercial",
    "packages/cli",
  ],
  // OCV5-546/550/1107:storage/gateway/commercial 依赖 kernel；其余经 storage/gateway 传递依赖。
  "packages/kernel": [
    "packages/storage",
    "packages/mcp-memory",
    "packages/gateway",
    "packages/channels/wechat",
    "packages/commercial",
    "packages/cli",
  ],
  "packages/storage": [
    "packages/mcp-memory",
    "packages/gateway",
    "packages/channels/wechat",
    "packages/commercial",
    "packages/cli",
  ],
  "packages/plugin-sdk": [
    "packages/gateway",
    "packages/channels/wechat",
    "packages/cli",
  ],
  "packages/mcp-memory": [],
  "packages/gateway": ["packages/commercial", "packages/cli"],
  "packages/channels/wechat": ["packages/commercial", "packages/cli"],
  "packages/commercial": ["packages/cli"],
  "packages/cli": [],
};

export interface GateRule {
  id: string;
  /** 人类可读:这条规则为什么存在 */
  comment: string;
  match: (file: string) => boolean;
  gates: GateId[];
  /** 额外纳入 typecheck 的 composite 工程(含自身)。函数形式按文件再裁一层。 */
  typecheckProjects?: CompositeProject[] | ((file: string) => CompositeProject[]);
  /** 是否要跑 web-react 的独立 tsc -b */
  typecheckWebReact?: boolean;
}

function isMdOrText(file: string): boolean {
  return /\.(md|txt|markdown)$/i.test(file);
}

/**
 * 显式映射表。多条规则命中取并集;没有任何规则命中 → 无本地自动门(不代表仅文档)。
 * 新增目录时往这里加一行,不要在 runner 里写隐式 if。
 */
export const GATE_RULES: GateRule[] = [
  {
    id: "ci-parity-sources",
    comment:
      "parity 门的三个权威源:workflow / check:v5 链 / docs/V5_CI.md job 表。" +
      "改任一源必须立刻核对,否则本地全量门与 CI 会再漂成两套。",
    match: (f) =>
      f === "package.json" ||
      f === ".github/workflows/v5-ci.yml" ||
      f === "docs/V5_CI.md" ||
      f === "scripts/check-ci-parity.ts",
    gates: ["check:ci-parity"],
  },
  {
    id: "tsconfig-or-lockfile",
    comment:
      "根/包 tsconfig 或 lockfile 变动会改变模块解析,单包裁剪不可信 → 全量 typecheck。",
    match: (f) =>
      f === "package.json" ||
      f === "package-lock.json" ||
      f === "tsconfig.json" ||
      f === "tsconfig.base.json" ||
      /(^|\/)tsconfig(\.[\w-]+)?\.json$/.test(f),
    gates: ["typecheck"],
    typecheckProjects: [...COMPOSITE_PROJECTS],
    typecheckWebReact: true,
  },
  {
    id: "incident-surface",
    comment:
      "check-v5-incident-regressions.ts 只扫描 gateway/commercial/web-react/protocol/storage/kernel " +
      "上的 fix(v5) 提交;改这些包或门自身时才跑。",
    match: (f) =>
      f.startsWith("packages/gateway/") ||
      f.startsWith("packages/commercial/") ||
      f.startsWith("packages/web-react/") ||
      f.startsWith("packages/protocol/") ||
      f.startsWith("packages/storage/") ||
      f.startsWith("packages/kernel/") ||
      f === "scripts/check-v5-incident-regressions.ts" ||
      /(^|\/)incidents\.json$/.test(f),
    gates: ["check:v5:incidents"],
  },
  {
    id: "e2e-selectors",
    comment:
      "e2e 用到的 testid/aria-label 必须在 web-react 非测试源码里真实存在。" +
      "改 e2e、选择器门、或 web-react 源码时跑。",
    match: (f) =>
      f.startsWith("e2e/") ||
      f === "scripts/check-v5-e2e-selectors.ts" ||
      (f.startsWith("packages/web-react/src/") && /\.(ts|tsx)$/.test(f)),
    gates: ["check:v5:e2e-selectors"],
  },
  {
    id: "tutorials",
    comment: "教程 JSONL 只追加 + 媒体路径契约。只在教程资产或门脚本变动时跑。",
    match: (f) =>
      f === "scripts/check-v5-tutorials.ts" ||
      f === "packages/web-react/TUTORIALS.md" ||
      f.includes("tutorial-sync-history.jsonl") ||
      f.includes("/tutorials/") ||
      /tutorial/i.test(f) && (f.startsWith("packages/web-react/") || f.startsWith("scripts/")),
    gates: ["check:tutorials"],
  },
  {
    id: "scheduler-wiring",
    comment:
      "扫描导出的生命周期类/工厂是否被 start(HealthPoller 事故)。" +
      "门脚本或任一 packages/*.ts 变动都可能引入未 start 的调度器。",
    match: (f) =>
      f === "scripts/check-schedulers.ts" ||
      (f.startsWith("packages/") && f.endsWith(".ts") && !f.endsWith(".d.ts") && !isMdOrText(f)),
    gates: ["lint:scheduler-wiring"],
  },
  {
    id: "agent-containers-sql",
    comment:
      "commercial 里读 agent_containers 必须显式过滤 state。只扫 commercial/src。",
    match: (f) =>
      f.startsWith("packages/commercial/src/") ||
      f === "packages/commercial/scripts/lint-agent-containers-sql.ts",
    gates: ["lint:agent-containers-sql"],
  },
  {
    id: "integ-tiers",
    comment:
      "每个 *.integ.test.ts 必须登记进 .github/integ-tiers。清单或 integ 文件变动时跑。",
    match: (f) =>
      f.startsWith(".github/integ-tiers/") ||
      f === "scripts/check-integ-tiers.ts" ||
      f.endsWith(".integ.test.ts") ||
      f === ".github/scripts/commercial-integ-gate.sh",
    gates: ["lint:integ-tiers"],
  },
  {
    id: "v5-ops",
    comment: "发布/回滚/ops 脚本的安全契约。scripts/ 下 ops 与其单测变动时跑。",
    match: (f) =>
      f.startsWith("scripts/__tests__/") ||
      f.startsWith("scripts/v5-") ||
      f.startsWith("scripts/lib/") ||
      f.startsWith("scripts/harness-gate/") ||
      f.startsWith("scripts/arch-measure/") ||
      f.startsWith("scripts/fixtures/g8-replay/") ||
      f === "scripts/gc-merged-worktrees.sh" ||
      f === "scripts/check-biome-changed.sh" ||
      f === "scripts/check-cross-family-audit.ts" ||
      f === "scripts/check-vlm-aesthetic-judge.ts" ||
      f === "packages/web-react/browser-tests/vlm-rubric/rubric.json" ||
      f === "scripts/check-feature-flags-ttl.ts" ||
      f === "deploy/v5/feature-flags-registry.json" ||
      f === "scripts/check-context-static.ts" ||
      f === ".github/context-eval-baseline.json" ||
      f === "scripts/context-release-scorecard.ts" ||
      f === "scripts/ocv5-496/export-codex-http-timing.py" ||
      f === "scripts/ocv5-605/container-archive-drill.ts" ||
      f === "scripts/deploy-v5/phaseStateMachine.ts" ||
      f === "scripts/oc-trace.ts" ||
      f === "scripts/check-v5-system-executor-proofs.ts" ||
      f === "scripts/check-v5-system-approval-proofs.ts" ||
      f === ".github/scripts/commercial-unit-gate.sh" ||
      f === ".github/scripts/commercial-unit-plan.mjs" ||
      f === ".github/scripts/commercial-unit-weights.json" ||
      f === "packages/kernel/package.json" ||
      f === "packages/protocol/package.json" ||
      f === "packages/protocol/src/browser.ts" ||
      f === "packages/protocol/src/index.ts" ||
      f === "packages/commercial/src/ws/userChatBridge.ts" ||
      f === "packages/commercial/src/ws/turnDispatchReceipt.ts" ||
      f === "scripts/oc-lease.sh" ||
      f === "scripts/check-architecture.ts" ||
      f === "scripts/check-architecture-zero.ts" ||
      f === "scripts/check-monotonic-baselines.ts" ||
      f === "scripts/check-incremental-hygiene.ts" ||
      f === "scripts/check-config-registry.ts" ||
      f === "scripts/check-changelog-guard.ts" ||
      f === "scripts/check-no-silent-model-downgrade.ts" ||
      f === "scripts/check-v5-route-sync.ts" ||
      f === "scripts/check-gate-couplings.ts" ||
      f === "scripts/check-ui-hard-gates.ts" ||
      f === "scripts/check-docs-links.ts" ||
      f === "scripts/check-script-test-orphan.ts" ||
      f === "scripts/script-test-orphan-allowlist.json" ||
      f === "scripts/check-ddl-audit-premerge.ts" ||
      f === "scripts/deploy-v5.sh" ||
      f === "scripts/deploy-v5-selfhost.sh" ||
      f === ".github/scripts/diff-known-failures.sh" ||
      f.startsWith(".github/known-failures/"),
    gates: ["test:v5:ops"],
  },
  {
    id: "governance-docs-links",
    comment:
      "OCV5-847/859: 治理权威文档与路径链接校验(只针对受治理文档,普通 docs/README 不进门)。",
    match: (f) =>
      f === "AGENTS.md" ||
      f === ".claude/CLAUDE.md" ||
      f === "docs/UI_DESIGN_SYSTEM.md" ||
      f === "docs/V5_SELFHOST_PLAYBOOK.md" ||
      f === "packages/web-react/AGENTS.md" ||
      f === "packages/commercial/AGENTS.md" ||
      f === "packages/gateway/AGENTS.md" ||
      f === "scripts/check-docs-links.ts",
    gates: ["check:docs-links"],
  },
  {
    id: "governance-ui-gates",
    comment:
      "OCV5-847/859: 静态 UI 硬门(滚动单写者 / z-index / 零学习文案 / reduced-motion),不拉重量级浏览器。",
    match: (f) =>
      f === "scripts/check-ui-hard-gates.ts" ||
      f === "packages/web-react/ui-static-baseline.json" ||
      f === "packages/web-react/design-tokens-counts.json" ||
      (f.startsWith("packages/web-react/src/") && /\.(ts|tsx|css)$/.test(f)),
    gates: ["check:ui-gates"],
  },
  {
    id: "governance-no-weak-downgrade",
    comment:
      "OCV5-847/859: 禁止静默降级至弱模型。任何 packages/*.ts(x) 或门脚本改动时跑秒级快门。",
    match: (f) =>
      f === "scripts/check-no-silent-model-downgrade.ts" ||
      (f.startsWith("packages/") && /\.(ts|tsx)$/.test(f) && !f.endsWith(".d.ts")),
    gates: ["check:no-weak-downgrade"],
  },
  {
    id: "governance-route-sync",
    comment:
      "OCV5-847/859: 容器路由 / bridge allowlist / BLOCKED_FOR_USER_RULES 三处同步门。",
    match: (f) =>
      f === "scripts/check-v5-route-sync.ts" ||
      f === "packages/gateway/src/server.ts" ||
      f === "packages/gateway/src/gatewayApplication.ts" ||
      f.startsWith("packages/gateway/src/routes/") ||
      f === "packages/gateway/src/bridgeApiAllowlist.ts" ||
      f === "packages/commercial/src/http/router.ts" ||
      f === "packages/commercial/src/__tests__/containerRouteProxyClosure.test.ts",
    gates: ["check:route-sync"],
  },
  {
    id: "governance-monotonic-baselines",
    comment:
      "OCV5-847/849/859: 跨基线单调防篡改门(预算 / 静态基线 / 布局基线 / flag 注册表)。",
    match: (f) =>
      f === "scripts/check-monotonic-baselines.ts" ||
      f === "packages/web-react/budgets.json" ||
      f === "packages/web-react/design-tokens-counts.json" ||
      f === "packages/web-react/ui-static-baseline.json" ||
      f === "packages/web-react/layout-invariants-baseline.json" ||
      f === "deploy/v5/feature-flags-registry.json",
    gates: ["check:monotonic-baselines"],
  },
  {
    id: "governance-changelog",
    comment: "OCV5-847/859: changelog.json 人工审批防误改快门。",
    match: (f) => f === "changelog.json" || f === "scripts/check-changelog-guard.ts",
    gates: ["check:changelog-guard"],
  },
  {
    id: "governance-feature-flags",
    comment: "OCV5-847/859: Feature Flags TTL 注册表快门。",
    match: (f) =>
      f === "deploy/v5/feature-flags-registry.json" ||
      f === "scripts/check-feature-flags-ttl.ts",
    gates: ["check:feature-flags-ttl"],
  },
  {
    id: "governance-pg-migration-safety",
    comment:
      "OCV5-849/859/1194: PG 零停机 Expand-Contract 纯机械静态迁移安全快门（0 大模型调用）。",
    match: (f) =>
      f === "scripts/check-pg-migration-safety.ts" ||
      f === "scripts/check-ddl-audit-premerge.ts" ||
      f.startsWith("scripts/harness-gate/") ||
      (/(?:^|\/)migrations\/.*\.sql$/i.test(f) &&
        !/(?:^|\/)(?:rollbacks|manual|compensations|deferred|__tests__)\//i.test(f) &&
        !/(?:\.test|\.spec)\./i.test(f)),
    gates: ["check:pg-migration-safety"],
  },
  {
    id: "governance-rest-contract",
    comment: "OCV5-849/859: 核心 5 域 REST API 契约快照与向后兼容快门。",
    match: (f) =>
      f === "scripts/check-rest-contract-compat.ts" ||
      f === "packages/protocol/src/httpContracts.ts" ||
      f === "packages/protocol/rest-contract-snapshot.json",
    gates: ["check:rest-contract"],
  },
  {
    id: "governance-context-static",
    comment:
      "OCV5-885: T-Static 上下文/提示词/压缩/记忆/技能合前快门(0-Token 离线账本+前缀不变性+内联契约+记忆/技能基准)。",
    match: (f) =>
      f === "scripts/check-context-static.ts" ||
      f === "scripts/lib/contextStaticFixtures.ts" ||
      f === ".github/context-eval-baseline.json" ||
      f === "scripts/v5-skill-shadow-eval.ts" ||
      f === "scripts/context-replay-eval.ts" ||
      f.startsWith("evals/context-golden/") ||
      f.startsWith("packages/mcp-memory/") ||
      f.startsWith("packages/commercial/src/intelligentUi/") ||
      f.startsWith("packages/commercial/agent-sandbox/platform-runtime/prompts/") ||
      f.startsWith("packages/commercial/agent-sandbox/ccb-baseline/skills/") ||
      f === "packages/gateway/src/sessionLifecycle.ts" ||
      f === "packages/gateway/src/sessionManager.ts" ||
      f === "packages/gateway/src/subprocessRunner.ts" ||
      f === "packages/gateway/src/v3ToolFailureReporter.ts" ||
      f === "packages/gateway/src/engine/resumedEnvelopeDedup.ts" ||
      /^packages\/gateway\/src\/sessionCheckpoint[^/]*\.ts$/.test(f) ||
      /^packages\/gateway\/src\/engine\/antigravity[^/]*\.ts$/.test(f) ||
      f === "packages/storage/src/contextJanitor.ts" ||
      /^packages\/storage\/src\/memory[^/]*\.ts$/.test(f) ||
      (f.startsWith("packages/gateway/src/") &&
        /(?:prompt|compact|context|memory|skill|autoDream|delegateModelCatalog|envProbe|collaboratorAgents)/i.test(
          f,
        )) ||
      (f.startsWith("packages/storage/src/") &&
        /(?:memory|skill|projectContext|archival)/i.test(f)) ||
      (f.startsWith("packages/commercial/src/") &&
        /(?:intelligentUi|coreMemory|memory|promptSlot|skill)/i.test(f)),
    gates: ["check:context:static"],
  },
  {
    id: "governance-fast-self",
    comment: "OCV5-847/849/859/947/1193: 改动治理快门脚本或并发调度器自身时跑整条秒级只读 check:governance:fast。",
    match: (f) =>
      f === "scripts/run-governance-fast.ts" ||
      f === "scripts/check-pool-behavior.ts" ||
      f === "scripts/check-ddl-audit-premerge.ts" ||
      f === "scripts/check-docs-links.ts" ||
      f === "scripts/check-ui-hard-gates.ts" ||
      f === "scripts/check-no-silent-model-downgrade.ts" ||
      f === "scripts/check-v5-route-sync.ts" ||
      f === "scripts/check-changelog-guard.ts" ||
      f === "scripts/check-feature-flags-ttl.ts" ||
      f === "scripts/check-rest-contract-compat.ts",
    gates: ["check:governance:fast"],
  },
  {
    id: "protocol-near-full",
    comment:
      "protocol 是跨包契约单一权威。改它必须近全量:所有包单测 + 前端 + 浏览器门 +" +
      "commercial unit/integ + 全量 typecheck。这是快车道的显式降级,不是漏裁。",
    match: (f) => f.startsWith("packages/protocol/"),
    gates: [
      "typecheck",
      "test:protocol",
      "test:cli",
      "test:channels",
      "test:gateway",
      "test:mcp-memory",
      "test:storage",
      "test:web-react",
      "test:browser",
      "test:commercial:unit:gate",
      "test:commercial:integ:shard",
      "lint:scheduler-wiring",
    ],
    typecheckProjects: [...COMPOSITE_PROJECTS],
    typecheckWebReact: true,
  },
  {
    id: "client-core",
    comment:
      "共享实现独立于 Web 的薄转出；同步 CI 的本包、Web、浏览器和事故检查。协议是其直接上游。",
    match: (f) => f.startsWith("packages/client-core/") || f.startsWith("packages/protocol/"),
    gates: [
      "test:client-core",
      "test:web-react",
      "test:browser",
      "check:v5:incidents",
      "test:desktop:conformance",
      "test:mobile:conformance",
    ],
    typecheckProjects: ["packages/client-core"],
    typecheckWebReact: true,
  },
  {
    id: "mobile-shell",
    comment: "Capacitor 的语法、类型、适配器契约是不同入口；不把壳测试当原生设备验证。",
    match: (f) => f.startsWith("apps/mobile/") || f === ".github/workflows/v5-mobile.yml",
    gates: ["check:mobile", "typecheck:mobile", "test:mobile:conformance"],
  },
  {
    id: "desktop-host",
    comment: "桌面 host 适配器一致性；真实安装包在专用工作流验证。",
    match: (f) => f.startsWith("apps/desktop/") || f === ".github/workflows/v5-desktop.yml",
    gates: ["test:desktop:conformance"],
  },
  {
    id: "node-agent-go",
    comment: "TypeScript 单测不编译 Go；沿用正式 build/vet → race test 两道入口。",
    match: (f) => f.startsWith("packages/commercial/node-agent/"),
    gates: ["build:node-agent", "test:node-agent"],
  },
  {
    id: "gateway",
    comment:
      "网关单测 + 自身及 dependents(commercial/cli)的 typecheck。" +
      "不拉 commercial 运行时套件:类型破裂由 scoped typecheck 抓住,运行时回归交给 CI 全量门。",
    match: (f) => f.startsWith("packages/gateway/"),
    gates: ["test:gateway", "typecheck", "lint:scheduler-wiring"],
    typecheckProjects: ["packages/gateway", "packages/commercial", "packages/cli"],
  },
  {
    id: "storage",
    comment: "storage 被 mcp-memory/gateway/wechat/commercial/cli 引用。",
    match: (f) => f.startsWith("packages/storage/"),
    gates: ["test:storage", "test:mcp-memory", "typecheck", "lint:scheduler-wiring"],
    typecheckProjects: [
      "packages/storage",
      "packages/mcp-memory",
      "packages/gateway",
      "packages/channels/wechat",
      "packages/commercial",
      "packages/cli",
    ],
  },
  {
    id: "mcp-memory",
    comment: "记忆子系统,composite 图上无 dependents。",
    match: (f) => f.startsWith("packages/mcp-memory/"),
    gates: ["test:mcp-memory", "typecheck"],
    typecheckProjects: ["packages/mcp-memory"],
  },
  {
    id: "channels",
    comment:
      "test:channels 扫整个 packages/channels。wechat 在 composite 图内,要带 dependents typecheck。",
    match: (f) => f.startsWith("packages/channels/"),
    gates: ["test:channels"],
    typecheckProjects: (f) =>
      f.startsWith("packages/channels/wechat/")
        ? ["packages/channels/wechat", "packages/commercial", "packages/cli"]
        : [],
  },
  {
    id: "web-react",
    comment: "jsdom 单测 + 真浏览器门 + 选择器/教程(源码变动时已由其它规则覆盖)。",
    match: (f) => f.startsWith("packages/web-react/"),
    gates: ["test:web-react", "test:browser", "typecheck"],
    typecheckWebReact: true,
  },
  {
    id: "web-react-browser-tests",
    comment: "browser-tests/ 是 test:browser 的本体,改它必须跑真 Chromium 门。",
    match: (f) => f.startsWith("packages/web-react/browser-tests/"),
    gates: ["test:browser"],
  },
  {
    id: "commercial-unit",
    comment:
      "商业 unit 基线 diff 门。改 commercial 源码/门脚本/known-failures 时跑。" +
      "与 integ 共用 commercial 锁,runner 必须串行这两门。",
    match: (f) =>
      f.startsWith("packages/commercial/") ||
      f === ".github/scripts/commercial-unit-gate.sh" ||
      f === ".github/scripts/commercial-unit-plan.mjs" ||
      f === ".github/scripts/commercial-unit-weights.json" ||
      f.startsWith(".github/known-failures/"),
    gates: ["test:commercial:unit:gate", "typecheck", "lint:agent-containers-sql"],
    typecheckProjects: ["packages/commercial", "packages/cli"],
  },
  {
    id: "commercial-integ",
    comment:
      "真 PG 语义。只在 integ 文件、integ 门脚本、梯队清单或 commercial db/http 核心变动时拉起," +
      "避免「改一行 commercial 注释也排队等 integ」。",
    match: (f) =>
      f.endsWith(".integ.test.ts") ||
      f.startsWith(".github/integ-tiers/") ||
      f === ".github/scripts/commercial-integ-gate.sh" ||
      f.startsWith("packages/commercial/src/db/") ||
      f.startsWith("packages/commercial/src/http/"),
    gates: ["test:commercial:integ:shard", "lint:integ-tiers"],
  },
  {
    id: "kernel",
    comment:
      "OCV5-546/550/1107:@openclaude/kernel(L1 core)。storage/gateway/commercial 依赖 kernel," +
      "改 kernel 要跑 kernel/gateway 单测,并建 kernel 及其全部传递 dependents。",
    match: (f) => f.startsWith("packages/kernel/"),
    gates: ["test:kernel", "test:gateway", "typecheck"],
    typecheckProjects: ["packages/kernel", ...TYPECHECK_DEPENDENTS["packages/kernel"]],
  },
  {
    id: "plugin-sdk",
    comment: "被 gateway/wechat/cli 引用,自身无独立 check:v5 单测脚本。",
    match: (f) => f.startsWith("packages/plugin-sdk/"),
    gates: ["test:gateway", "typecheck"],
    typecheckProjects: [
      "packages/plugin-sdk",
      "packages/gateway",
      "packages/channels/wechat",
      "packages/cli",
    ],
  },
  {
    id: "cli",
    comment: "CLI 既有独立单测也有 composite 构建；Gateway 的联动测试交由 CI。",
    match: (f) => f.startsWith("packages/cli/"),
    gates: ["typecheck", "test:cli"],
    typecheckProjects: ["packages/cli"],
  },
  {
    id: "fastpath-self",
    comment:
      "快车道自身:映射/调度改动必须跑自己的单测(挂在 test:v5:ops 文件清单里)和 parity," +
      "防止有人把 check:v5:fast 误加进 check:v5 链。",
    match: (f) =>
      f === "scripts/select-gates.ts" ||
      f === "scripts/run-v5-fast.ts" ||
      f === "scripts/__tests__/selectGates.test.ts" ||
      f === "scripts/__tests__/huggingfaceTransformersStub.test.ts",
    gates: ["test:v5:ops", "check:ci-parity"],
  },
];

export interface GateTrigger {
  file: string;
  ruleId: string;
  comment: string;
}

export interface TypecheckPlan {
  /** 空 = 不跑 typecheck */
  projects: CompositeProject[];
  webReact: boolean;
  /** 覆盖了全部 composite 工程时,runner 应直接 `npm run typecheck` */
  fullComposite: boolean;
}

export interface GateSelection {
  files: string[];
  selected: GateId[];
  skipped: GateId[];
  triggers: Record<GateId, GateTrigger[]>;
  typecheck: TypecheckPlan;
}

function normalizeFile(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

function projectsForRule(rule: GateRule, file: string): CompositeProject[] {
  const raw = rule.typecheckProjects;
  if (!raw) return [];
  if (typeof raw === "function") {
    return (raw as (f: string) => CompositeProject[])(file);
  }
  return raw;
}

export function selectGates(files: string[]): GateSelection {
  const normalized = [...new Set(files.map(normalizeFile).filter(Boolean))].sort();
  const selected = new Set<GateId>();
  const triggers = {} as Record<GateId, GateTrigger[]>;
  const projects = new Set<CompositeProject>();
  let webReact = false;

  for (const file of normalized) {
    for (const rule of GATE_RULES) {
      if (!rule.match(file)) continue;
      for (const gate of rule.gates) {
        selected.add(gate);
        triggers[gate] ??= [];
        triggers[gate].push({ file, ruleId: rule.id, comment: rule.comment });
      }
      for (const p of projectsForRule(rule, file)) projects.add(p);
      if (rule.typecheckWebReact) webReact = true;
    }
  }

  // typecheck 工程非空时,保证 typecheck 门在 selected 里
  if (projects.size > 0 || webReact) {
    selected.add("typecheck");
    if (!triggers.typecheck?.length) {
      triggers.typecheck = [
        {
          file: normalized[0] ?? "(derived)",
          ruleId: "typecheck-dependents",
          comment: "由其它规则的 typecheckProjects / typecheckWebReact 推导",
        },
      ];
    }
  }

  const selectedList = ALL_GATE_IDS.filter((id) => selected.has(id));
  const skipped = ALL_GATE_IDS.filter((id) => !selected.has(id));
  const projectList = COMPOSITE_PROJECTS.filter((p) => projects.has(p));

  return {
    files: normalized,
    selected: selectedList,
    skipped,
    triggers,
    typecheck: {
      projects: projectList,
      webReact,
      fullComposite: projectList.length === COMPOSITE_PROJECTS.length,
    },
  };
}

export function gateMeta(id: GateId): GateMeta {
  const meta = ALL_GATES.find((g) => g.id === id);
  if (!meta) throw new Error(`unknown gate: ${id}`);
  return meta;
}

/** 按 cost 分波:cheap → medium → expensive → very-expensive。同波内无锁并行、有锁串行。 */
export const COST_PHASES: GateCost[] = ["cheap", "medium", "expensive", "very-expensive"];

export function groupByPhase(ids: GateId[]): { cost: GateCost; gates: GateMeta[] }[] {
  return COST_PHASES.map((cost) => ({
    cost,
    gates: ids.map(gateMeta).filter((g) => g.cost === cost),
  })).filter((p) => p.gates.length > 0);
}
