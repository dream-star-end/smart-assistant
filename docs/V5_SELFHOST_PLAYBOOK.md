# OpenClaude V5 Dogfood（原 Selfhost）权威开发、架构、门禁与快发总手册

> **⚠️ 单主干统一（2026-12-09，OCV5-1164 / OCV5-1165 U4）**：全系统已收敛为唯一代码主干 **`feat/v5-aurora-rewrite`**（覆盖个人版 `dogfood`、商业版 `prod` 及桌面端/移动端独立 Tag 轨）。原 `feat/v5-selfhost` 分支、双分支同步/防漂移工具（`promote-selfhost-to-aurora.ts`、`oc-sync-preflight.ts`、`check-v5-two-tree-divergence.ts`、`selfhost-only.txt`、`oc-selfhost-land.sh`）与 8 个 `v5-selfhost-*.yml` workflow（`commercial` / `gates` / `tests` / `web-react` / `release-gates` / `gate-receipts` / `host-memory` / `security-weekly`）已归档/删除；CI 统一收口到 `.github/workflows/v5-ci.yml`（见 `docs/V5_CI.md`），`dogfood` 部署统一经 `scripts/deploy-v5.sh --env=dogfood`（分派到 `scripts/deploy-v5-selfhost.sh`）或 `scripts/oc-lease.sh register --mode ride`，`--env=prod`/缺省仍为 `kl-mirror` 商业生产轨。

> **权威定位与规则分工边界**：
> - **本文是单主干 `feat/v5-aurora-rewrite` 下 `dogfood`（个人版 `v3-dev-sg`，物理目录沿用 `/opt/openclaude/openclaude-v5-selfhost`）研发、门禁与快发轨道的唯一权威手册**。
> - **运行时助手人格与日常行为红线**：归属共享持久卷 `/home/agent/.openclaude/agents/main/CLAUDE.md` 与执行端 `action-policy.yaml`，不在本仓库文档重复双写。
> - **`prod`（商业版 `kl-mirror`，同属单主干 `feat/v5-aurora-rewrite`）发布权威手册**：见 `docs/V5_DEV_PLAYBOOK.md`（与本文按 `dogfood` vs `prod` 双环境发布轨分工协作；`prod` 严守 `v5-release-queue.sh`、PR/CI `same-tree-evidence` 绿门、L0/L1 蓝绿切流、4 条生产红线，且 `kl-mirror` 为个人版自治永久物理禁区）。
> - **薄路由与包级技术不变量**：30 秒极速路由卡见 `AGENTS.md`，单主干双轨与 Worktree 隔离路由见 `CLAUDE.md`，UI/UX 设计宪章见 `docs/UI_DESIGN_SYSTEM.md`，包级技术红线见 `packages/web-react/AGENTS.md`、`packages/commercial/AGENTS.md`、`packages/gateway/AGENTS.md`。
> - **门禁清单真实权威（防数字漂移）**：本地默认阻断快门以 `scripts/run-governance-fast.ts` 为准（默认 **9 项 `core` 门**）；PR/push CI 阻断与 advisory 分层以 `.github/workflows/v5-ci.yml`（`docs/V5_CI.md`）为准；本地推送前守卫以 `.githooks/pre-push` 为准，宿主机 `gh pr merge` 物理合入守卫以 `scripts/harness-gate/gh-pr-merge-guard.sh` 为准。

---

## 1. 系统拓扑、四进程作用域与环境隔离

### 1.1 四进程作用域与后端 L0–L6 / 前端 F0–F5 分层

仓库在 `arch/modules.json` 中定义了 4 个进程作用域（`browser` / `master` / `egress` / `container`）与单向分层架构作为工程不变量（自 2026-12-01 OCV5-955 脱重甲起，`scripts/check-architecture.ts`、`scripts/check-gate-couplings.ts` 及文件环/子域基线在个人版 CI 中均已降级为非阻断 **advisory**，不再阻断开发与发车，详见 §6）：

- **后端单向分层（L0 → L6）**：
  - `L0` 契约与类型：`packages/protocol/src/`（`browser`/`master`/`egress`/`container` 共享，严禁混入 Node 专有内置模块）、`packages/plugin-sdk/src/`、`packages/commercial/src/types/`
  - `L1` 基础内核与风味：`packages/kernel/src/`、日志、风味规则（`packages/commercial/src/flavor/flavor-rules.json`）、Gateway 核心类型
  - `L2` 持久化与配置权威：`packages/commercial/src/db/`、`packages/storage/src/`、配置注册表
  - `L3–L5` 领域服务、计费权威、协议通道、引擎适配与路由组装
  - `L6` 进程入口与装配层
- **前端细化分层（F0 → F5，`packages/web-react/src/`）**：
  - `F0 web-primitives`：`components/ui/` + `lib/utils.ts` + `lib/ui/` + `styles.css` Token（零业务依赖）
  - `F1 web-lib`：`lib/`（排除 `lib/chat/` 与 `lib/timeline/`；唯一允许直接 `fetch` 的前端域）
  - `F2 web-state`：`lib/chat/`、`lib/timeline/` 与持久化/状态机（禁反向依赖 `F4`）
  - `F3 web-hooks`：`hooks/`（仅可依赖 `F0/F1/F2`，严禁反向依赖 `F4` 组件）
  - `F4 web-domains`：10 个平行业务域（`web-domain-chat | sidebar | workbench | swarm | sites | settings | manage | admin | iui | studio`），跨域经 `F2` 事件/状态或公开入口
  - `F5 web-app`：`App.tsx` / `AppDialogs.tsx` / `appLazyViews.tsx` / `admin/{main,AdminApp,AdminShell}.tsx` 壳层装配，禁堆砌业务逻辑
- **文件级循环与子域边界参考**：`arch/file-cycles-baseline.json` 与 `arch/subdomain-violations-baseline.json` 保留为 `scripts/check-architecture.ts` 的 advisory 体检基线，重构时应尽量不新增循环依赖或跨子域直连。
- **跨包导入与共享工具硬规**：全仓严禁跨包相对路径导入，一律使用 `@openclaude/<pkg>`；跨包通用纯工具（`sha256Hex` / `asRecord` / `isRecord` / `errMsg` / `sleep` / `atomicWriteJson` / `readBoundedJson` / `sendJson`）统一沉淀于 `packages/kernel/src/sharedUtils.ts`；变更 `gateway`/`protocol`/`storage`/`cli` 后必须跑 `node packages/cli/scripts/build-container-gateway.mjs` 验证容器打包。

### 1.2 单主干双环境发布轨与客户端 Tag 轨隔离红线

全系统仅 1 条代码主干 `feat/v5-aurora-rewrite`，通过 `flavor` / `deployEnv` 硬锁、`ConfigRegistry` 与宿主机物理边界实现环境隔离：

| 发布轨道 / 端侧 | Canonical 主干与隔离边界 | 铁律 |
|---|---|---|
| **`dogfood`（个人版 `v3-dev-sg`·本文主域）** | `feat/v5-aurora-rewrite`（物理目录沿用 `/opt/openclaude/openclaude-v5-selfhost`，`uid=3` 端口 18790，`--env=dogfood`） | Worktree 必须基于 `origin/feat/v5-aurora-rewrite` 建在共享持久卷 `/home/agent/.openclaude/workspace/wt-<ticket>` 并播种暖 `dist-types`/`.tsc-cache`（禁放宿主机私有 `/opt/openclaude/wt-*` 或临时目录）；容器内仅 `/home/agent/.openclaude/` 持久；合入单主干后走 `oc-lease.sh register --mode ride` 或 `scripts/deploy-v5.sh --env=dogfood` |
| **`prod`（商业版 `kl-mirror`·生产域）** | `feat/v5-aurora-rewrite`（物理目录 `/opt/openclaude/openclaude-v5-aurora`，独立宿主机 `kl-mirror` A/B 槽，`--env=prod`） | `kl-mirror`（`ser135234097086`）为个人版自治永久物理禁区（`oc-governor.sh` `PROD_HOST_HARD_LOCK` 永久拒绝）；开工与发布必读 `docs/V5_DEV_PLAYBOOK.md`；“看下/查下”仅限只读诊断 |
| **桌面端 / 移动端** | `feat/v5-aurora-rewrite`（单主干 + 独立发布 Tag：`desktop-v*` / `mobile-v*`） | `apps/desktop/**`（Win+macOS Electron）与 `apps/mobile/**`（Capacitor）随单主干演进，app-only 改动禁入 V5 server 发布队列或 `scripts/deploy-v5.sh`，分别经 `.github/workflows/v5-desktop.yml` / `.github/workflows/v5-mobile.yml` 发布 |

- **诊断前置核验**：查线上代码行为前必核容器 `MANIFEST.json` 的 `sourceCommit` 与宿主 HEAD 一致，严禁把旧快照当当前主干排查；**严禁**执行 `systemctl restart openclaude*` 绕过发布列车。

---

## 2. 强模型主权、存储分层与单权威源

### 2.1 强模型主权（第一红线）与执行端只读隔离

- **禁黑盒弱模型暗降**：主对话、`/btw` 快问、Cron 定时任务、`ai_review` 预审必须保持显式选定的强模型，严禁任何后台回退分支静默降级至弱模型；轻量模型仅限显式隔离的无决策杂务（标题/索引）或用户手动显式指定（由 `scripts/check-no-silent-model-downgrade.ts` / `npm run check:no-weak-downgrade` 拦截，属本地 9 项 `core` 阻断快门之一）。
- **主开发自写闭环 & 跨家族审查降级为按需 advisory（OCV5-955）**：
  - 个人版由主战模型在共享持久卷 worktree 直接写码、运行本地快门与定向单测完成闭环。
  - 自 2026-12-01（OCV5-955）起，个人版**取消默认强制跨家族审计与 Architecture Steward 硬门**：`scripts/check-cross-family-audit.ts` 在 `.github/workflows/v5-ci.yml` 中已设为非阻断 advisory（`continue-on-error: true`），本地 `npm run check:governance:fast`、`.githooks/pre-push` 及发车列车均不再要求跨家族回执。
  - 若涉及高危 T2 变更（破坏性 DDL、计费/扣费、鉴权/多租户/密钥、核心网关/协议/发布）、主动需要第二视角或进入 `prod`（`kl-mirror`）发布轨，按单主干规则上跨家族审计，或按需调用 `scripts/arch-steward-review.sh` / `scripts/codex-review.sh`（`prod` 轨遵守 `docs/V5_DEV_PLAYBOOK.md` 独立审查流程）。
- **团队模式「一开关两策略」**：*审议（deliberation）* 走多家族并行 panel + 五段对比（共识/矛盾/部分覆盖/独有洞见/盲点）；*执行（execution）* 走领域拆分 + 逐条核对 runId/状态/产物路径，严禁把失败/超时成员包装成功，超长证据显式标截断。
- **顾问与只读角色执行端硬禁写**：`advisor`、`auditor`、`verifier` 与只读诊断的无写/无执行/无 `skill_save`/无嵌套委派必须在执行端工具白名单物理拦截（`packages/protocol/src/advisorNoWrite.ts`、`packages/gateway/src/actionPolicyEngine.ts`、`packages/protocol/src/actionPolicy.ts`），绝不只靠 prompt 声明；无法证明工具限制生效的引擎禁止开放为顾问。

### 2.2 PG + SQLite Sidecar 务实分层与单权威源

- **Master PostgreSQL 权威**：Selfhost 主库为 PostgreSQL（`OC_SESSIONS_STORE=pg`），迁移入口 `packages/commercial/src/db/migrate.ts`，启动由 `packages/commercial/src/db/sessionsStoreAuthority.ts` 四元组矩阵 fail-closed 裁决。
- **容器 SQLite Sidecar（设计内分层）**：容器本地 `sessions.db`、`taskboard.db`、`delegate-jobs.db`、`delegate-inflight-surface.db` 属有意识的性能与隔离分层而非遗留债务；**严禁运行中删除或移动 `sessions.db`**（会触发 WAL 撕裂与重启静默建空库而 `healthz` 假绿），仅当跨机多节点共享需求触发时再迁 PG。
- **单一权威源铁律**：模型可执行性、价格冻结/结算（`packages/commercial/src/billing/`）、Agent 身份、会话 tape/live、调度（`npm run lint:scheduler-wiring`）、发布态、平台能力提示词（`packages/commercial/agent-sandbox/platform-runtime/prompts/platform-capabilities.md` 与 `packages/gateway/src/promptSlots.ts` fallback）各持唯一权威源，禁止双写分叉或用 user skill shadow 掩盖平台基线 bug。
- **多租户路由三处同步（CI 阻断门）**：`packages/gateway/src/server.ts` 暴露的敏感/memory 子路由、`packages/gateway/src/bridgeApiAllowlist.ts` 与 `packages/commercial/src/http/router.ts`（`BLOCKED_FOR_USER_RULES`）必须三处精确同步，由 `scripts/check-v5-route-sync.ts`（`npm run check:route-sync`）机械守恒。

---

## 3. 高可靠代码 5 律、状态四象限与迁移三问

### 3.1 高可靠代码 5 律

1. **Upsert 守卫函数依赖律**：`ON CONFLICT (k) DO UPDATE ... WHERE` 等值守卫仅能比对冲突键 `k` 函数决定的列；`RETURNING` 0 行必显式区分「守卫为假」与「行不存在」。
2. **结构化可重试分类律**：写失败在抛出点附带结构化 retryable 标记，跨层禁止用正则匹配错误文案决定是否重试；永久失败绝不进入重试、毒化或断连风暴。
3. **单例 Latch 与退避重置律**：进程内任何 latch/熔断位必须具备 TTL 或显式恢复路径；客户端重连退避严禁在 `onopen` 立刻清零，须在连接稳定超过阈值后重置。
4. **懒加载与 Owner 围栏律**：前端禁裸 `React.lazy`（必须经 `packages/web-react/src/components/ChunkErrorBoundary.tsx` / `LazyBoundary` 包裹）；全局互斥锁在跨会话切换/请求终态/组件卸载三出口幂等释放；所有异步边界（含 `response.json()` 后与 `finally`）重核 `账号 epoch → 项目 → 会话/工单 → 请求`；持久失败条目须服务端 ACK 后方可清除。
5. **缓存与安全边界契约**：Box 路由坚持走 Box，维持会话级提示词冻结（`packages/gateway/src/promptFreeze.ts`）+ Antigravity 续轮去重与固定 `launchHome`；`remote-driver-v4` 策略变更同步 `policySha256`、`readOnly` fail-closed 白名单、`cc5-att-us` 固定端口 `22022`；Sites `/api/*` 走 `bwrap` 沙箱与 AES-256-GCM 密文 env，`editor` 不可篡改 `server/api.mjs`。

### 3.2 核心改动自查：状态演化四象限 & 迁移阶段 0 三问

- **状态演化四象限自查**（触碰跨包状态/协议/存储/计费/权限时动工前自检）：
  1. **旧数据缺失新字段**：老行/旧缓存/跨版本 payload 缺省新字段时如何零崩溃兼容？
  2. **多流并发与分片/上限溢出**：多标签页、并发 turn、队列满/单分片超限时是否保持守恒？
  3. **乱序与迟到异步幂等**：晚到的旧响应、重连重放、重复回调是否被幂等忽略而不覆写新态？
  4. **取消/切换/卸载锁释放**：Abort、切会话、切账号、组件卸载时锁/定时器/订阅是否 100% 清理？
- **数据库迁移阶段 0 三问（写 SQL 前必答，属保命底线 #1）**：
  1. 新迁移先上库、旧版本服务仍在运行期间，旧代码读写是否 100% 兼容？
  2. DDL 是否会长时间锁表或阻塞线上读写（强制 Expand-Contract 两步迁移，先加可空/带默认列、`NOT VALID` 约束与 `CONCURRENTLY` 索引）？
  3. 若发布回滚到旧码，旧代码读新库是否无错？
  - 对应阻断门（PR CI + 本地快门/pre-push + 宿主 `gh pr merge` 守卫）：`scripts/check-pg-migration-safety.ts`（`npm run check:pg-migration-safety`，零停机 Expand-Contract 危险 DDL 硬拦截）、`scripts/check-ddl-audit-premerge.ts`（`npm run check:ddl-audit:premerge`，合入单主干前非白名单 DDL `1+1` 自动审计与 `fileDigests` 内容签名凭证签发，配合宿主机 `scripts/harness-gate/gh-pr-merge-guard.sh`）、`scripts/v5-selfhost-migration-precheck.sh`、`scripts/v5-selfhost-migration-compat-check.sh`（加法兼容迁移门）、`npm run lint:migration-order`，以及核心 5 域 REST 契约门 `scripts/check-rest-contract-compat.ts`（`npm run check:rest-contract`）。

---

## 4. 测试真实业务结果铁律（零假绿）与安全/质量门分层

- **业务不变量优先**：每条测试必须对应真实用户可见业务不变量，走真实入口验证终态（审批核真实 permission response，计费核双池 ledger 收敛，崩溃恢复由新子进程仅靠持久态完成，UI 核真 React + 真 CSS + 真实量级数据）；**禁止**以 mock called、静态 HTML 替身或源码正则冒充功能验收。
- **有效红绿负控**：测试对旧缺陷/关闭防线必须真红，对候选修复真绿；导入失败、全 skip、过滤后 0 用例执行均视为无效。
- **严格证据分层口径**：`推送 ≠ 过测 ≠ 合入 ≠ 上线 ≠ 容器生效`；「重启后消失」不是根治修复。报告必须含场景、expected/actual、SHA、run/fail/skip 计数与 exit code。
- **阻断门 vs 异步 Advisory 质量工具分层（OCV5-955 对齐）**：
  - **强阻断安全与防假绿门（Blocking）**：
    - `scripts/check-security-sast.ts --enforce`（`npm run check:security-sast`）：密钥泄漏零容忍 + SQL 拼接 / Shell 注入 / 无界循环串行 await 拦截（本地 9 项 `core` 门 + CI 阻断 + 列车阻断）。
    - CI 阻断的防假绿与契约门：`npm run check:governance:fast`（核心安全与结构守卫）、`npm run check:test-retries`（封堵静默 retry）、`npm run lint:integ-tiers`（集成测试梯队登记）、`npm run check:v5:e2e-selectors`、`npm run check:ui-gates`、`npm run check:route-sync`、`npm run check:rest-contract`，以及 `packages/kernel/src/testing/propertyCheck.ts` 驱动的核心状态机属性测试与各包单测（均已纳入 `v5-ci.yml` 与 `check:v5` 同源校验）。
  - **已拆分为每日慢速治理巡检（`.github/workflows/v5-governance-slow.yml`）的历史质量棘轮与治理工具（Non-blocking for PR）**：
    - 4 项静态质量棘轮（`scripts/check-file-size-ratchet.ts`、`scripts/check-ai-smells-ratchet.ts`、`scripts/check-complexity-ratchet.ts`、`scripts/check-clones-ratchet.ts`）、跨基线单调校验（`scripts/check-monotonic-baselines.ts`）、A0/A1 裁判（`scripts/check-a0-monotonic.ts`）、债务 TTL（`scripts/check-debt-ttl.ts`）、事故账本校验（`scripts/check-v5-incident-regressions.ts`、`scripts/check-incident-ledger-superset.ts`）与 `changelog.json` 守卫（`scripts/check-changelog-guard.ts`）统一由 `npm run check:governance:fast -- --legacy-all` 与 `scripts/check-dead-code-weekly.ts` 在每日慢速巡检 workflow 中运行并产出 JSON 回执，**不再阻断开发、合入与发车**。
    - 周度安全与健康巡检（原 security-weekly workflow 已于 OCV5-1165 退役，改为按需本地运行）保留 `scripts/check-dead-code-weekly.ts` 与 `scripts/check-mutation-weekly.ts`（`npm run check:mutation:weekly`），结果用于异步清理而非阻塞发版。

---

## 5. 自治迭代快车道、熔断与发布闭环

### 5.1 个人版风险分级快车道（`T0 / T1 / T2` 与人工拍板红线）

| 级别 | 触发范围 | 提交前缀 | 本地快门建议 | CI 与合并策略 |
|---|---|---|---|---|
| **T0** | env / 文案 / 配置 / 文档 | `chore/docs(v5):` | `<15s`（相关单测 + `npm run check:docs-links`） | **不上审**；PR 阻断 CI 绿灯即可合入 |
| **T1** | 单包 UI / 样式 / 组件 / 局部 Bug | `ui/bug/perf/refactor/fix(v5):` | 迭代 `<20s` / 收口 `<60s`（目标单测 + 增量 `tsc` + `npm run check:ui-gates`；改入口/CSS 跑 `npm run build:web-react`） | **不上审**；CI 跑前端单测 / `typecheck:preview` / `test:browser` / 布局不变量与 L1 静态门，阻断绿灯即可合入 |
| **T2** | 跨包、`gateway` / 协议 / 存储 / 计费 / 迁移 / 权限 | `bug/perf/refactor/fix(v5):`（**`dogfood` 轨不强制 `Incident:` trailer**） | `<2min`（四象限/迁移三问自查 + 目标单测 + `npm run check:governance:fast`（9 项 `core` 门）+ 涉容器包跑 `node packages/cli/scripts/build-container-gateway.mjs`） | **日常/非高危 `dogfood` 改动不强制跨家族审；高危 T2（破坏性 DDL、计费/扣费、鉴权/多租户/密钥、核心网关/协议/发布）上跨家族审（上限 `1+1`）**；CI 阻断以 `.github/workflows/v5-ci.yml` 为准，绿灯即可合入 |
| **保命底线 / 独立 Agent 自动审计** | `dogfood` 自动执行破坏性 DB 迁移（`migrations/*.sql`）与日成本熔断；商业生产机 `kl-mirror`（`ser135234097086`）与 `prod` 部署永久物理硬锁 | 候选分支 PR | 准备 PR + 完整影响评估与回滚方案；先提交干净迁移 commit 跑通 `npm run check:governance:fast`（触发 `check-ddl-audit-premerge.ts`） | **`dogfood` 非白名单/破坏性 `migrations/*.sql` 自动审计已前移至合入单主干 `feat/v5-aurora-rewrite` 之前**（`check:governance:fast` + `.githooks/pre-push` + 宿主机 `gh pr merge` 守卫 `scripts/harness-gate/gh-pr-merge-guard.sh` 统一调 `oc-governor premerge-ddl-audit`）：严格执行 **`1+1` 有界收敛**（首审一次性输出完整结构化 `blockers` 清单落盘 + ≤1 轮增量闭环复核，禁无状态拉锯，2 轮未闭环即 `DDL_AUDIT_CONVERGENCE_CAP_REACHED` fail-closed 熔断），过审签发绑定精确 SQL 字节摘要的 `fileDigests` 内容签名凭证，供合入单主干后的发车列车毫秒级零重审复用（`db/rollbacks/*.sql`、`db/manual/*.sql`、`db/compensations/*.sql`、`db/deferred/*.sql` 不误报）；**商业生产机 `kl-mirror` 与 `prod` 部署永久物理硬锁（`PROD_HOST_HARD_LOCK`，exit 21，绝不调用模型、绝不放行）** |

- **提交前缀简化（OCV5-955）**：个人版不再强制区分 `fix(v5):` 与 `bug(v5):`，也不再要求 `Incident: INC-YYYYMMDD-SLUG` trailer；`scripts/check-v5-fix-trailers.sh` 已退出默认快门、CI 与 `.githooks/pre-push`（仅在显式 `--legacy-all` 或 `V5_SELFHOST_FULL_PRE_PUSH=1` 时运行）。
- **多会话并发防踩踏**：并行改码前必须声明触碰面，触碰面有交集时**强制串行**，各自在独立 worktree 开发。
- **CI 结果判读**：阻断 job 变红必须修根因；`continue-on-error: true` 的 advisory 步骤仅供质量观测，不阻断合入（若出现明显由本次改动引入的真实缺陷则顺手修复）。

### 5.2 按需有界复核、队长三判与止损熔断

- **按需复核 `1+1` 硬上限**：日常/非高危 `dogfood` 改动默认不强制外部审查；高危 T2 跨家族审计或主动发起独立复核严格执行 **1 轮完整 diff 首审 + 最多 1 轮同会话增量复核**，**绝不进入第 3–4 轮审查乒乓**（`prod` 商业发布轨另按 `docs/V5_DEV_PLAYBOOK.md` 要求执行）。
- **队长三判裁决**：复核审出以下三类非真阻断项，队长直接裁决驳回、留痕并另记待办停派：
  1. 范围外老问题（非本次 diff 引入）；
  2. 过度防御或脱离真实入口的极端理论构造（无具体输入 → 错误结果复现）；
  3. 风格/命名/可读性/锦上添花测试（P2 及以下）。
  若存在真实主路径安全、多租户越权、账务资金或数据损坏阻断且无法收敛，立即升级人类决策。
- **本地止损三律**：① 严禁 `sleep >= 60` 干等；② 同一命令/错误连续失败 2 次必须换排障策略；③ 单次连续工具调用接近 80 次主动拆分阶段交付。
- **2 轮 CI 自动熔断**：PR 推送后若阻断 CI 失败，Agent 最多自动修复 **2 轮**（第 1 轮修 lint/格式/显式报错，第 2 轮修根因逻辑/测试）；第 2 轮仍未全绿立刻熔断停止烧算力，生成结构化失败归因卡移交人类。

### 5.3 个人版 Flag 上线即启用 + 判停秒回 + Lease 搭车回调

- **Flag 上线即启用（跳过 2h shadow 窗）**：个人版根治件 Feature Flag 上线即直切 `enforce`（无依赖开关同窗合并，拒绝层层开关官僚）。所有活跃 Flag 必须登记在 `deploy/v5/feature-flags-registry.json`（默认 TTL ≤30 天，由 `scripts/check-feature-flags-ttl.ts` / `npm run check:feature-flags-ttl` 巡检）。
- **判停自动秒回**：上线后若命中任一判停信号（新红卡出现、委派失败率上升、`mismatch > 0`、`healthz` 异常），立即秒回至 `off` 并事后通报；**无明确根因证据禁止二次重试**。
- **Lease Center 搭车回调（0 轮询等待）**：PR 合入单主干 `feat/v5-aurora-rewrite` 后，立即执行（或经统一部署入口 `scripts/deploy-v5.sh --env=dogfood`）：
  ```bash
  scripts/oc-lease.sh register --resource deploy:selfhost --mode ride --sha <40hex> --ticket OCV5-xxx
  ```
  看到 `▶ 已登记` 立即收口本回合，严禁挂起轮询或空烧上下文；宿主 `lease-worker.timer`（30s）自动校验并推进精简发车列车，结算 `survivor committed` 且 `.complete.sourceCommit ⊇ want_sha` 后自动回调。

---

## 6. 个人版脱重甲与单主干双轨守恒：3 条物理保命底线与真实门禁矩阵（OCV5-955 / OCV5-1164）

自 2026-12-01 起（并于 2026-12-09 收口至单主干 `feat/v5-aurora-rewrite`，原 `feat/v5-selfhost` 已归档退役），`dogfood` 轨道（个人版 `v3-dev-sg`）彻底脱掉过度治理重甲（`prod` 轨道即商业版 `kl-mirror` 在同一主干下仍独立保留完整企业级发布与 PR/CI 门禁），仅守 **3 条物理保命底线**：

1. **底线 1 · 不丢数据**：
   - **合入单主干前 DDL 自动审计前移 + `1+1` 收敛 + 内容凭证跨合入复用（OCV5-1193）**：`scripts/harness-gate/oc-governor.sh`（`premerge-ddl-audit` / `check-blast-radius`）仅对自动执行迁移目录（`migrations/*.sql`）机械拦截破坏性/非白名单 SQL DDL（`DROP TABLE/COLUMN`、`TRUNCATE`、无保护改列类型等，`DESTRUCTIVE_DDL_LOCKED`），不再对 `db/rollbacks/*.sql`、`db/manual/*.sql`、`db/compensations/*.sql`、`db/deferred/*.sql` 等手工/回滚脚本误报。该自动审计已前移至**合入单主干 `feat/v5-aurora-rewrite` 之前**的三道关口：`npm run check:governance:fast`（`scripts/check-ddl-audit-premerge.ts`，无 SQL 改动 `<30ms` 静默零开销跳过，未提交脏非白名单 SQL 直接拦截防绕过）、`.githooks/pre-push` 及宿主机 `gh pr merge` 物理包装守卫 `scripts/harness-gate/gh-pr-merge-guard.sh`。命中非白名单 DDL 时拉起只读独立审计 Agent（`scripts/harness-gate/agent-audit-approval.sh`）严格执行 **`1+1` 有界收敛**（第 1 轮首审完整结构化 `blockers` 阻断清单落盘冻结 + 未改码重跑幂等不扣轮次 + 第 2 轮仅核首审闭环与增量回归，严禁无状态拉锯，超 2 轮仍未闭环触发 `DDL_AUDIT_CONVERGENCE_CAP_REACHED` 硬熔断）；过审后自动签发带 `fileDigests`（及同批前置配套迁移 `companionDigests`）的内容签名爆破凭证，PR 合入单主干生成新 merge SHA 后发车列车毫秒级自动校验内容摘要并零重审复用（篡改任意 1 字节 SQL 立即失效）。
   - `scripts/check-pg-migration-safety.ts`、`scripts/v5-selfhost-migration-precheck.sh` 与 `scripts/v5-selfhost-migration-compat-check.sh` 守住零停机与只做加法迁移。
   - 严禁运行中删除或移动容器本地 `sessions.db`。
2. **底线 2 · 不打死网关**：
   - 本地与 CI 守住核心构建（前端生产构建、`oc-memory-mcp`、容器 gateway 打包）、类型/单测与无状态快门。
   - 切流后 `v5_selfhost_post_cutover_retention_gate` 在 `committed` 前执行 `/healthz` + `run-retention.sh`；任一失败立即触发官方 `--rollback` 秒级回滚并核验旧 live 健康。
   - **已移除「7 天 ≥2 次回滚自动切 `debt_first` 或锁死系统」**（`arch/debt-ttl-policy.json` 已设 `autoFreeze: false` / `debtFirstPolicy.enabled: false`）：回滚仅写入 `rollbacks.jsonl` 记账与告警，绝不因回滚锁死后续修复。
3. **底线 3 · 不破产 / 不漏密 / 不越界**：
   - **不漏密**：`scripts/check-security-sast.ts --enforce` 在本地、CI 与发车列车全链路阻断硬编码密钥与高危注入。
   - **不破产**：保留 `oc-governor.sh` `check-cost-breaker` 单日算力预算熔断与 `emergency_stop` 人工急停；日成本熔断触发时发车护栏支持通过 `oc-governor auto-audit-breaker` 由只读独立审计 Agent 全自动裁决解锁或保持 fail-closed 拦截。
   - **不越界**：`oc-governor.sh` 与 `agent-audit-approval` 永久物理拒绝商业生产机 `kl-mirror`（`ser135234097086`）与 `prod` 部署（`PROD_HOST_HARD_LOCK`，exit 21，绝不建单、绝不调用模型）；非生产 `dogfood` 主机通过 root-owned `control/single-trunk-dogfood.json` 放行单主干 `feat/v5-aurora-rewrite` 的 `dogfood` 轨道发车（未配置该文件时保持 fail-closed 拦截）。
   - **已解除的内耗重甲**：个人版默认移除 `.github/CODEOWNERS` 人工审签、`BILLING_CORE_LOCKED`、人工等待队列与 Arch Steward 回执阻断（计费目录变更改为日志提示放行，仅显式设 `OC_GOVERNOR_STRICT_BILLING_LOCK=1` 时恢复拦截；保留审批单与审计轨迹全量透明展示）。

### 6.1 真实生效的三层门禁矩阵（以源码为准）

| 层级 | 权威源码 | 默认阻断内容（Blocking） | 已降级为异步 Advisory / Opt-in |
|---|---|---|---|
| **本地快门** | `scripts/run-governance-fast.ts`（`npm run check:governance:fast`） | **9 项 `core` 门**：`security-sast`、`pg-migration-safety`、`ddl-audit-premerge`、`agent-containers-sql`、`scheduler-wiring`、`no-weak-downgrade`、`context-static`、`incremental-hygiene`、`config-registry` | 原历史治理/棘轮/A0/Steward/trailer/docs/ui 等项均移入 `--legacy-all` 异步体检 |
| **本地 pre-push & 宿主 `gh pr merge`** | `.githooks/pre-push`、`scripts/harness-gate/gh-pr-merge-guard.sh` | **4 项推送守卫 + 宿主合入守卫**：禁删分支/强推、禁脏工作树、PG 静态安全检查（`check-pg-migration-safety.ts`）、合前 DDL 自动审计（`check-ddl-audit-premerge.ts`），加宿主机 `/usr/local/bin/gh` 包装器拦截未过审 SQL PR 合入单主干 | `fix-trailers`、`file-size-ratchet`、`a0-monotonic` 仅设 `V5_SELFHOST_FULL_PRE_PUSH=1` 时运行 |
| **PR / push CI** | `.github/workflows/v5-ci.yml` | `migration-precheck` + `migration-compat`（加法迁移）、`Biome`（增量）、无状态快门（`schedulers`/`agent-containers-sql`/`test-retries`/`integ-tiers`/`e2e-selectors`/`docs-links`/`ui-hard-gates`/`no-weak-downgrade`/`v5-route-sync`/`feature-flags-ttl`/`context-static`）、`security-sast`、`pg-migration-safety`、`rest-contract`、核心单测与 `watch-gate` | `file-size-ratchet`、`incident-ledger`、`monotonic-baselines`、`changelog-guard`、`a0-monotonic`、`ai-smells`/`complexity`/`clones` 棘轮、`debt-ttl`、`arch-steward`、`architecture`、`gate-couplings`、`githubMergedPrEquivalence` 均设 `continue-on-error: true` |
| **发车列车** | `scripts/lib/v5-selfhost-governance-gates.sh`、`scripts/lib/v5-selfhost-train-guards.sh`、`deploy/v5/selfhost-release-gates.json` | 仅跑 `tier: "core"` 保命门（`security-sast`、`pg-migration-safety`、前端/`oc-memory-mcp` 生产构建、完整性/迁移兼容校验）+ `emergency_stop` / `cost-breaker` / `prod` 生产机硬锁 + 切流后 `/healthz` & retention 自动回滚 | 历史重型静态治理门、旧 proof 队列与 `fix-trailers` 默认跳过；按需全检设 `V5_SELFHOST_FULL_GOVERNANCE_GATES=1` |

### 6.2 P1 发布快车道、零中断切流与极速开发底座（OCV5-957）

1. **Fast / Full 双车道自动分流（`scripts/lib/v5-selfhost-lane-policy.sh`）**：
   - **Full Lane 触发路径**：`migrations/**`（含 `packages/*/migrations/**`）、`packages/protocol/**`、`package-lock.json`、`bun.lock`、`claude-code-best/package.json`、`runtime-image-pin.json`、`deploy/**`；其余约 85% 日常功能 / UI / Bug / 脚本改动自动走 **Fast Lane**（支持 `--lane auto|fast|full` 或 `OC_V5_SELFHOST_LANE` 覆盖，`kl-mirror` 生产机硬锁、破坏性 DDL 硬拦截、密钥 SAST、日成本熔断无条件生效）。
   - **Fast Lane**：`v5-lease-worker.sh` 跳过前置 15 分钟 GitHub Actions 阻塞（改为 Post-push 异步巡检），合流防抖缩短至 `V5_TRAIN_FAST_DEBOUNCE_SEC=15s`；`deploy-v5-selfhost.sh` 保持 3 道秒级硬门（SAST + 破坏性 DDL / 迁移零缺口 + 前端/核心构建与 donor 复用），切流后跳过 3.5 分钟外部 LLM 金丝雀 C3，改为本地确定性验收（`/healthz` + `oc-build` + 15s 进程存活 0 5xx，失败 0.1s 自动秒退旧槽）。
   - **Full Lane**：保留前置 CI 绿灯校验与 45s 防抖，默认开启签名门禁回执消费（`V5_SELFHOST_GATE_RECEIPT_CONSUME=1`，该回执 workflow 已随 OCV5-1165 退役，未命中一律安全降级本地执行，绝不静默跳过）。
2. **单主干合入与搭车发车（原 `oc-selfhost-land.sh` 已于 OCV5-1165 删除）**：
   - 现行收口改为常规 PR 或严格 `--ff-only` 推送合入单主干 `origin/feat/v5-aurora-rewrite`（本地先过 `npm run check:governance:fast` + 触碰面快检），合入后执行 `scripts/oc-lease.sh register --resource deploy:selfhost --mode ride --sha <sha> --lane <lane>` 搭车发车，或直接调用统一部署入口 `scripts/deploy-v5.sh --env=dogfood`。
3. **切流零中断底座（优雅排空 + 旧槽保热 + 容器 Runtime 原子软链）**：
   - **网关双槽优雅排空**（`scripts/v5-selfhost-dual-slot-lib.sh`）：默认开启 `SELFHOST_GRACEFUL_DRAIN=1`、`SELFHOST_GRACEFUL_DRAIN_MAX_SEC=600`、`SELFHOST_OLD_SLOT_WARM_SEC=300`；切流后旧槽保持 `cutover-fence` 拒接新流量、轮询真实在飞 turn 等待自然归零（无在飞 0s 跳过 4509，仅超宽限期才发 `POST /internal/v5/drain-ws` 兜底）；排空后旧槽热备保热 5 分钟支持 0.1s 快速回切，下次发车自动安全回收或同版复用（设 `SELFHOST_GRACEFUL_DRAIN=0` 可回退传统立即踢连行为）。
   - **容器 Runtime 原子软链**（`scripts/v5-runtime-release-lib.sh` + `packages/commercial/src/agent-sandbox/runtimeSymlinkMount.ts`）：`v5_runtime_atomic_switch_symlink` 通过同目录临时软链 + `mv -Tf` 原子更新 `runtime-current -> rel-*`（启用 `OC_RUNTIME_SYMLINK_MOUNT=1` 时，`oc_hotcfg_activate_saga` 自动原子切链并在失败时回滚，容器挂载只读父目录 `/run/oc/runtime-releases:ro`，纯 release 更新不再强杀运行中容器，向后兼容旧直接 bind-mount）。
4. **宿主机/容器极速工作树工具（`scripts/oc-dev-wt.sh`）**：
   - 基于共享持久卷裸仓对象池 `.git-bare/smart-assistant.git`（默认基线 `origin/feat/v5-aurora-rewrite`），支持 `init` / `sync` / `create`（`<3s` 零拷贝建树 + `node_modules` 软链 + `--seed-tsc` 暖态播种 + 宿主机 root 自动 `chown 1000:1000`）/ `list [--json]` / `clean`（默认脏树保护）/ `prune`（仅清扫过期干净僵尸树）/ `seed-tsc`，硬拦截受保护目录与 live/donor 保护目录。

---

## 7. 「Agent 自主拍板 vs 必经人工拍板」权威决策边界表

| 决策领域 | Agent 可完全自主拍板并闭环 | 必经人工拍板（HITL 红线） |
|---|---|---|
| **个人版 UI/UX 与日常工程** | `OCV5-145` 授权下，T0/T1/T2 日常功能、组件精雕、交互/性能修复、重构与门禁/配置维护，阻断 CI 全绿后合入并搭车上线 | 修改品牌北极星/主视觉方向；涉法律协议、备案文案或面向用户的 `changelog.json` 正式发布公告 |
| **个人版 Feature Flag 与回滚** | 根治件上线即切 `enforce`；同窗合并无依赖开关；命中判停指标立即秒回 `off` 并通报；稳定后清理过期 Flag | 不可逆数据清理/格式破坏开关；延长过期 Flag TTL 或改为 `permanent: true`；无明确根因的回滚后二次重试 |
| **按需复核与范围争议** | 主动发起复核时在 `1+1` 上限内按队长三判自主驳回范围外/过度防御/理论构造/P2 项并留痕停派 | 真实主路径安全、多租户越权或账务资金阻断，在当前范围内无法收敛 |
| **CI 失败与异常熔断** | 阻断 CI 第 1、2 轮自主修复重推；本地同错 1 次后换策略排障 | **阻断 CI 连续 2 轮仍失败自动熔断**；连续 2 次同错无法破局；触发 `cost-breaker` 或 `emergency_stop` 后的解除 |
| **任务单状态流转** | 入口创建 `backlog`（不自批）；有明确授权且具备真实交付证据时按规审计关单并回读 | 无明确关单授权时交人验收；**`cancel`（取消）与 `reopen`（重开）永远仅限人类** |
| **运行态模式与外部写动作** | `action-policy.yaml` `allow` 动作、经强模型 `ai_review` 通过的低风险动作 | **进入计划模式（`EnterPlanMode`）** 必经用户同意；`human_approval` 档外部写动作；云浏览器登录/2FA/CAPTCHA 人工接管 |
| **多环境、数据与核心资金** | 商业版生产只读诊断；`dogfood` 常规代码、脚本、预算与测试迭代（已取消仓库级人工 `CODEOWNERS` 锁） | **商业版 `prod`（`kl-mirror`）生产变更/发布/切流**；**破坏性/锁表 DB 迁移**；**资金/计费实质口径改动**；**重建仍在跑他会话的容器** |

---

## 8. 常用本地验证与按需体检命令速查

```bash
# 1. 本地默认保命快门（9 项 core 门，权威清单见 scripts/run-governance-fast.ts）
npm run check:governance:fast
git config core.hooksPath .githooks

# 2. 按改动面增补的 CI 阻断项本地预检
npm run check:docs-links                                           # 改文档/AGENTS/PLAYBOOK
npm run check:ui-gates                                             # 改前端 UI/样式/滚动
npm run check:route-sync                                           # 改敏感/memory 路由
npm run check:rest-contract                                        # 改核心 5 域 REST 契约
npm run lint:migration-order                                       # 改 PG 迁移编号
npm run check:pg-migration-safety -- --base origin/feat/v5-aurora-rewrite # 改 PG SQL 迁移（静态零停机安全）
npm run check:ddl-audit:premerge -- --base origin/feat/v5-aurora-rewrite  # 改 PG SQL 迁移（合前 1+1 自动审计与内容凭证）
npm run check:feature-flags-ttl                                    # 改 Feature Flag 注册表

# 3. 核心包单测与构建
npm run test:web-react && npm run build:web-react
npm run test:commercial:unit:gate
npm run test:gateway && node packages/cli/scripts/build-container-gateway.mjs
npm run test:protocol && npm run test:kernel && npm run test:storage && npm run test:mcp-memory && npm run test:channels

# 4. 可选异步体检工具（个人版非阻断 advisory，按需执行）
npm run check:governance:fast -- --legacy-all
npx tsx scripts/check-architecture.ts --enforce
npx tsx scripts/check-gate-couplings.ts --check
npm run check:file-size
npm run check:monotonic-baselines
npm run check:a0-monotonic
npm run check:ai-smells
npm run check:complexity
npm run check:clones
npm run check:debt-ttl
npm run check:cron-liveness
npm run check:dead-code
npm run check:mutation:weekly
npm run check:cockpit-digest
npx tsx scripts/check-release-gate-parity.ts
# 高风险改造可选第二视角（非阻断）：scripts/arch-steward-review.sh --author-model <dev-model>

# P1 极速工作树与受控直通收口（OCV5-957）
scripts/oc-dev-wt.sh create wt-<ticket> --branch feat/<slug> --seed-tsc
# （scripts/oc-selfhost-land.sh 已于 OCV5-1165 删除；收口改走常规 PR + scripts/oc-lease.sh register）

# 核心包单测与构建
npm run test:web-react && npm run build:web-react
npm run test:commercial:unit:gate
npm run test:gateway && node packages/cli/scripts/build-container-gateway.mjs
npm run test:protocol && npm run test:storage && npm run test:mcp-memory && npm run test:channels
```
