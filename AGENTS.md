# OpenClaude 源码工程导航地图（Map, Not Manual）

> **定位声明**：本文是**代码仓库改码 30 秒薄路由卡**，服务于所有在源码库开发/审查的 Coding Agent（**不是**容器运行时助手提示词 `/opt/openclaude/AGENTS.md` 或持久卷 `/home/agent/.openclaude/agents/main/CLAUDE.md`）。个人版唯一权威工程手册见 `docs/V5_SELFHOST_PLAYBOOK.md`，商业版唯一权威手册见 `docs/V5_DEV_PLAYBOOK.md`，跨分支与 Worktree 隔离路由见 `CLAUDE.md`。

## 1. 30 秒极速执行路由卡（V5 Selfhost `feat/v5-selfhost`）

| 改动范围 | 分级 & 提交前缀 | 动工前必读 | 本地秒级快门 | PR CI 与合并策略 |
|---|---|---|---|---|
| 换 env / 文案 / Logo / 文档 | **T0**<br>`chore/docs(v5):` | 本文 | 相关单测 + `npm run check:docs-links`（`<15s`）；**不上审** | 增量 Biome + 文档死链；阻断绿灯即可合入 |
| 单包 UI / 组件 / 局部 Bug（不动协议/迁移） | **T1**<br>`ui/bug/perf/refactor/fix(v5):` | `docs/UI_DESIGN_SYSTEM.md` + 包级 `AGENTS.md` | 目标包单测 + 增量 `tsc` + `npm run check:ui-gates`（改入口/CSS 加 `npm run build:web-react`）；**不上审** | `test:web-react` / `typecheck:preview` / `test:browser` / 布局不变量 + L1 静态门与选择器；**阻断 CI 2 轮熔断转人** |
| 跨包 / `gateway` / 协议 / 存储 / 计费 / 迁移 / 权限 | **T2**<br>`bug/perf/refactor/fix(v5):`（个人版已取消 `fix(v5):`+`Incident:` 强制 trailer） | `docs/V5_SELFHOST_PLAYBOOK.md` + 包级 `AGENTS.md` | `npm run check:governance:fast`（默认 6 项 core 保命门）+ 目标单测 + 涉容器包补跑 `node packages/cli/scripts/build-container-gateway.mjs`；**个人版默认不上跨家族审**（`[仅商业版 feat/v5-aurora-rewrite]` 仍按 `docs/V5_DEV_PLAYBOOK.md` 走独立审查） | 以 `.github/workflows/v5-selfhost-gates.yml` 阻断面为准（SAST、PG 零停机/加法迁移、REST 契约、无状态快门及核心单测；棘轮/A0/Steward/账本均为 advisory）；**阻断 CI 2 轮熔断转人** |
| 破坏性/锁表 DB 迁移、商业生产、资金/计费实质口径 | **保命底线 / 人工拍板** | `docs/V5_SELFHOST_PLAYBOOK.md`（商业版读 `docs/V5_DEV_PLAYBOOK.md`） | 仅候选分支准备 PR + 完整影响与回滚证据；**个人版已取消 A 类 `CODEOWNERS` 强制 `@dream-star-end` 审签**（`[仅商业版 feat/v5-aurora-rewrite]` 保留独立 CODEOWNERS 审签） | 个人版仅守 3 条物理保命底线（不丢数据、不打死网关、不破产/不漏密/不越界），上述高危项**必经人类拍板** |

## 2. 十大北极星红线（一句话钩子）

- **P1 强模型主权**：主脑、`/btw`、Cron、`ai_review` 严禁黑盒降级弱模型，不写死思考深度（`npm run check:no-weak-downgrade`）。
- **P2 Clarvy Atelier 设计感**：组件级精雕暖中性双主题，拒绝仅换暖色与主聊/二级页断层（`docs/UI_DESIGN_SYSTEM.md`）。
- **P3 零学习成本无限续聊**：后台静默压缩/合并/可逆归档，禁向用户暴露 `checkpoint_reset`、80% 催压缩横幅。
- **P4 结果先于过程与红卡不可变**：单过程区线性流 + 极简完成单行；「厨房 ≠ 上桌」；计划重启不出红，真故障红卡不可变，工具报错中性折叠。
- **P5 空间工作台与对话内闭环**：左指挥右 Workbench（移动 2-Bar）+ `present_task_approval` 对话内审批，禁割裂跳页。
- **P6 交互与状态不变量**：聊天 `scrollTop` 仅由 `controller` 单 writer 写入；全链 Owner 围栏；嵌套弹窗留父子树；禁裸 `React.lazy`。
- **P7 测试证明真实业务结果**：真实入口 + 真实终态 + 有效红绿负控，禁止 mock/假绿；推送 ≠ 过测 ≠ 上线 ≠ 容器生效。
- **P8 精简保命闭环与零轮询**：遵守 `T0/T1/T2` 快车道与 Lease 搭车（`scripts/oc-lease.sh`），禁轮询烧 token；个人版取消默认跨家族审，仅主动复核或 `[仅商业版 feat/v5-aurora-rewrite]` 时走有界审查。
- **P9 边界安全与人类主权**：`EnterPlanMode` 必经用户同意；顾问/只读执行端硬禁写；个人版与商业版物理隔离；商业生产只读诊断优先。
- **P10 个人版仅守 3 条物理保命底线（OCV5-955）**：不丢数据（禁破坏性 PG DDL）、不打死网关（切流自动回滚、不因回滚锁死）、不破产/不漏密/不越界（SAST + 预算熔断 + 禁触商业分支）；原 A 类 CODEOWNERS/棘轮/单调基线在个人版已降级为异步 advisory（`[仅商业版 feat/v5-aurora-rewrite]` 独立保留企业级治理）。

## 3. 权威文档与包级地图

- **V5 个人版（Selfhost）唯一权威手册**：`docs/V5_SELFHOST_PLAYBOOK.md`（3 条物理保命底线、架构分层、高可靠 5 律、状态四象限、迁移三问、决策边界）
- **UI/UX 设计与门禁宪章**：`docs/UI_DESIGN_SYSTEM.md`（Clarvy Atelier、`--z-*` 11 档、5+1 字号、交互铁律、6 层 UI 门禁）
- **V5 商业版（Aurora）唯一权威手册**：`docs/V5_DEV_PLAYBOOK.md` 与 `docs/V5_ROADMAP_2026H2.md`（`[仅商业版 feat/v5-aurora-rewrite]` 开工必读）
- **跨分支路由与隔离铁律**：`CLAUDE.md`（产品线隔离、Worktree、只读诊断边界与商业版 dx P0 紧急通道）
- **包级高频技术不变量**：`packages/web-react/AGENTS.md` | `packages/commercial/AGENTS.md` | `packages/gateway/AGENTS.md`
- **本地默认保命快门**：`npm run check:governance:fast` — 默认执行 **6 项 `core` 保命门**（`security-sast`、`pg-migration-safety`、`agent-containers-sql`、`scheduler-wiring`、`no-weak-downgrade`、`context-static`；权威清单以 `scripts/run-governance-fast.ts` 为准，原治理/棘轮/A0/Steward/trailer 门已移入 `--legacy-all` 异步体检）；PR/push CI 阻断与 advisory 权威清单见 `.github/workflows/v5-selfhost-gates.yml`。

## 4. 分支、Worktree 与诊断只读边界（BLOCKING）

- **三线物理隔离**：Selfhost=`feat/v5-selfhost`（uid=3 共享卷 `/home/agent/.openclaude/workspace/wt-<ticket>` + 暖 `dist-types`/`.tsc-cache`，禁 host 私有 `/opt/openclaude/wt-*`）；商业版=`feat/v5-aurora-rewrite`；Windows App=`feat/v5-windows-app`（分支 `<type>/v5-windows-<slug>`，禁进 server 发布队列或 `scripts/deploy-v5.sh`）。
- **并发与工作树**：并行/主树脏时强制独立 git worktree；多会话触碰面有交集强制串行；不得覆盖他人改动；详细命令见 `CLAUDE.md`。
- **只读诊断红线**：「看下/啥问题/是否正常/先告诉根因」仅授权只读，禁部署、回退、重启或写生产数据；健康目标由 `deploy_state.active_slot` 推导；production mutation 唯一 owner 为持有官方 flock 且 lease fencing meta（`deploy_id`）+ invocation nonce 与 marker 匹配的进程，未证实 owner 保持只读。
- **`changelog.json`**：面向用户的 `releases[]` 发布公告由 boss 决定，AI 严禁擅改（个人版 CI 中 `scripts/check-changelog-guard.ts` 为 advisory 非阻断；`[仅商业版 feat/v5-aurora-rewrite]` 保留强门拦截）。

## 5. 用例卫生（BLOCKING，OCV5-343）

- 改动导致已有用例**过期**（行为有意变化）→ 同 PR 更新断言并写明依据；**无用**（功能删除/重复）→ 删除；断言仍正确 → 修产品，**严禁为凑绿放宽或删有效用例**。
- `npm run test:web-react` 必须 100% 全绿，「与基线相同、0 新增」不合格（受 `.github/workflows/v5-selfhost-web-react.yml` 守卫）。

## 6. 按需 Codex 审查规则（仅显式触发或 `[仅商业版 feat/v5-aurora-rewrite]` 适用）

个人版 `feat/v5-selfhost` 默认**不强制**外部 Codex 审查；仅在被明确要求「审查/review/审计」或商业版分支要求时按本节执行（「Codex 审计 PASS」= 输出 `APPROVED`）：
1. **范围**：仅审本次 diff 及直接调用方/被调用方；既有老问题最多单行列入「非阻断」。
2. **严重度**：仅 **P0/P1**（正确性/崩溃/丢数/安全/计费/数据完整性/保命门被削弱或绕过）阻断；风格/命名/锦上添花测试一律 P2 非阻断。
3. **轮次记忆与上限**：第 2 轮起只核上轮 P0/P1 修复及新增 diff，不重提已定设计决定。个人版若主动发起复核，**硬上限 `1+1`**（1 轮首审 + 最多 1 轮增量复核，到上限由队长三判裁决）；`[仅商业版 feat/v5-aurora-rewrite]` 小改 1 轮、大改最多 3 轮。
4. **用例卫生即 P1**：改行为未同 PR 同步过期用例或令 `npm run test:web-react` 变红，按 P1 报并给出失败用例名。
5. **固定输出**：无 P0/P1 仅首行 `APPROVED`（可选「非阻断:」单行列 P2）；有 P0/P1 首行 `REQUEST_CHANGES`，逐项 `[P0|P1] 文件:行 — 原因 — 复现(输入/状态 → 错误结果)`（无复现降为非阻断）；沙箱跑不了测试仅说明一次。
6. **统一调用**：`scripts/codex-review.sh --base <ref> --round <N> --max-rounds <M> [--prev <file>] [--decisions <file>] [--focus <msg>] -o <out>`。
