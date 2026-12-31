# OpenClaude 源码工程导航地图（Map, Not Manual）

> **定位声明**：本文是**代码仓库改码 30 秒薄路由卡**，服务于所有在源码库开发/审查的 Coding Agent（**不是**容器运行时助手提示词 `/opt/openclaude/AGENTS.md` 或持久卷 `/home/agent/.openclaude/agents/main/CLAUDE.md`）。全系统自 2026-12-09 起统一为单主干 `feat/v5-aurora-rewrite`（原 `feat/v5-selfhost` 已归档退役）：`dogfood`（个人版 `v3-dev-sg`）研发与快发手册见 `docs/V5_SELFHOST_PLAYBOOK.md`，`prod`（商业版 `kl-mirror`）发布手册见 `docs/V5_DEV_PLAYBOOK.md`，单主干双环境与 Worktree 隔离路由见 `CLAUDE.md`，全仓文档总导航与架构总览见 `docs/README.md` 与 `docs/ARCHITECTURE.md`。

**变更影响**：开工用 `npm run impact -- --intent "任务关键词"` 找入口及反例；提交前用 `npm run impact -- --base <共同基准SHA> --peer <相邻分支>`，PR 见 V5 change impact。未知、未跑、跳过都不等于业务通过；[责任分配与证据绑定](docs/V5_IMPACT.md)。

## 1. 30 秒极速执行路由卡（单主干 `feat/v5-aurora-rewrite`）

**个人版定向单测**：蜂群和并行开发在容器工作树根优先用 `scripts/v5-local-test.sh <具体文件.test.ts> ...`（[限制与回退](docs/V5_BUILD_POOL.md)），无需改宿主软链，不把单测与全量编译串在一个 host 命令里。

**个人版独立树不取产物的开发预检**：按 [隔离池入口与回退边界](docs/V5_BUILD_POOL.md) 优先在容器的工作树根运行 `python3 -I -B scripts/v5-build-pool.py <profile>`；正式构建、合并门仍走下面的原命令。

| 改动范围 | 分级 & 提交前缀 | 动工前必读 | 本地秒级快门 | PR CI 与合并策略 |
|---|---|---|---|---|
| 换 env / 文案 / Logo / 文档 | **T0**<br>`chore/docs(v5):` | 本文 | 相关单测 + `npm run check:docs-links`（`<15s`）；**不上审** | 增量 Biome + 文档死链；阻断绿灯即可合入 |
| 单包 UI / 组件 / 局部 Bug（不动协议/迁移） | **T1**<br>`ui/fix/bug/perf/refactor(v5):` | `docs/UI_DESIGN_SYSTEM.md` + 包级 `AGENTS.md` | 目标包单测 + 增量 `tsc` + `npm run check:ui-gates`（改入口/CSS 加 `npm run build:web-react`）；**不上审** | `test:web-react` / `typecheck:preview` / `test:browser` / 布局不变量 + L1 静态门与选择器；**阻断 CI 2 轮熔断转人** |
| 跨包 / `gateway` / 协议 / 存储 / 计费 / 迁移 / 权限 | **T2**<br>`fix/bug/perf/refactor(v5):` | `docs/V5_SELFHOST_PLAYBOOK.md`（涉 `prod` 发布另读 `docs/V5_DEV_PLAYBOOK.md`）+ 包级 `AGENTS.md` | `npm run check:governance:fast`（默认 10 项纯机械 core 保命门，0 LLM 调用）+ 目标单测 + 涉容器包补跑 `node packages/cli/scripts/build-container-gateway.mjs`；**`dogfood` 默认 0 `auditor`；仅 `prod` 高危红线或用户显式点名时按需 1 轮非阻断核查** | `dogfood` 提 PR 后登记搭车，worker 等必需 CI 绿灯后代合；`prod` 仍须经 `.github/workflows/v5-ci.yml` `same-tree-evidence` 绿门与 `v5-release-queue.sh` |
| 破坏性/锁表 DB 迁移、`prod`（`kl-mirror`）发布、资金/计费/鉴权/多租户/密钥 | **纯机械保命底线 / `prod` 高危变更** | `docs/V5_SELFHOST_PLAYBOOK.md` + `docs/V5_DEV_PLAYBOOK.md` | 仅候选分支准备 PR + 完整影响与回滚证据；仓库级已取消默认人工 `CODEOWNERS` 与所有阻断式 LLM 门禁 | `dogfood` 守纯机械物理保命底线（0 阻断 LLM：`check-pg-migration-safety` + `oc-governor` 确定性破坏性 DDL 黑名单仅拦 `migrations/*.sql` 真破坏操作，常规 `FUNCTION`/`GRANT`/`REVOKE`/`DROP CONSTRAINT`/安全 `DO $$` 与 `db/rollbacks/` 直接放行；`/healthz` 探针失败 0.1s 秒退旧槽；SAST+日成本熔断）；个人版助手可按用户明确指令直接排查与操作 `kl-mirror`/`prod`（无物理禁区），未获指令的高危生产变更须白话审批卡（破坏性 DDL、计费/扣费/套餐、鉴权/多租户/密钥、核心发布/回退解锁） |

普通修复可自由使用 `fix(v5):` / `bug(v5):`，默认不再强制要求 `Incident:` trailer（已有登记事故的回归断言仍由 `npm run check:v5:incidents` 守卫）。

**同型号双池行为**：本地与 remote-driver-v4 是执行位置，不是两份产品。公共能力优先改共享层。新增回合字段、引擎能力或适配器接口时，在 `scripts/check-pool-behavior.ts` 标明负责的场景并补双端测试；故意受限的能力验明确拒绝或安全替代，禁止为了对齐解除授权、削弱本地。运行 `npm run check:pool-behavior`；发布后不能把本地回落当作远端实证。见 [双池验收](docs/V5_POOL_BEHAVIOR.md)。

## 2. 十大北极星红线（一句话钩子）

- **P1 强模型主权**：主脑、`/btw`、Cron、`ai_review` 严禁黑盒降级弱模型，不写死思考深度（`npm run check:no-weak-downgrade`）。
- **P2 Clarvy Atelier 设计感**：组件级精雕中性极简灰白 / 深石墨 + 克制蓝双主题（以 `packages/web-react/src/styles.css` 为色板 SSoT，严禁擅自改回旧版偏暖米黄底或棕橙色系），拒绝浅层换肤与主聊/二级页断层（`docs/UI_DESIGN_SYSTEM.md`）。
- **P3 零学习成本无限续聊**：后台静默压缩/合并/可逆归档，禁向用户暴露 `checkpoint_reset`、80% 催压缩横幅。
- **P4 结果先于过程与红卡不可变**：单过程区线性流 + 极简完成单行；「厨房 ≠ 上桌」；计划重启不出红，真故障红卡不可变，工具报错中性折叠。
- **P5 空间工作台与对话内闭环**：左指挥右 Workbench（移动 2-Bar）+ `present_task_approval` 对话内审批，禁割裂跳页。
- **P6 交互与状态不变量**：聊天 `scrollTop` 仅由 `controller` 单 writer 写入；全链 Owner 围栏；嵌套弹窗留父子树；禁裸 `React.lazy`。
- **P7 测试证明真实业务结果**：真实入口 + 真实终态 + 有效红绿负控，禁止 mock/假绿；推送 ≠ 过测 ≠ 上线 ≠ 容器生效。
- **P8 精简保命闭环与零轮询**：遵守 `T0/T1/T2` 快车道与 Lease 搭车（`scripts/oc-lease.sh`），禁轮询烧 token；日常/非高危 `dogfood` 改动取消默认跨家族审，仅高危 T2 变更、显式点名复核或 `prod` 发布轨按 §6 走有界审查。
- **P9 边界安全与人类主权**：`EnterPlanMode` 必经用户同意；顾问/只读执行端硬禁写；个人版助手可按用户指令直接排查与操作 `kl-mirror`/`prod`（无物理禁区），商业生产只读诊断优先。
- **P10 单主干双轨治理底线**：`dogfood` 仅守 3 条纯机械保命底线——不丢数据（禁自动迁移破坏性 PG DDL）、不打死网关（切流 `/healthz` 失败秒退旧槽、不因回滚锁死）、不破产/不漏密（SAST + 日成本熔断），原棘轮/单调基线/A0 降为异步 advisory；`prod`（`kl-mirror`）正式发版守 `same-tree-evidence`、L0/L1 蓝绿与高危变更审批。

## 3. 权威文档与包级地图

- **`dogfood`（个人版）研发与快发权威手册**：`docs/V5_SELFHOST_PLAYBOOK.md`（3 条物理保命底线、架构分层、高可靠 5 律、状态四象限、迁移三问、决策边界）
- **UI/UX 设计与门禁宪章**：`docs/UI_DESIGN_SYSTEM.md`（Clarvy Atelier、`--z-*` 11 档、5+1 字号、交互铁律、6 层 UI 门禁）
- **`prod`（商业版 `kl-mirror`）发布权威手册**：`docs/V5_DEV_PLAYBOOK.md` 与 `docs/V5_ROADMAP_2026H2.md`（涉 `prod` 发布轨开工必读）
- **单主干路由与双环境隔离铁律**：`CLAUDE.md`（`dogfood`/`prod`/客户端 Tag 轨隔离、Worktree、只读诊断边界与商业版 dx P0 紧急通道）
- **全仓文档总导航与架构总览**：`docs/README.md` | `docs/ARCHITECTURE.md`（历史文档归档见 `docs/archive/README.md`）
- **包级高频技术不变量**：`packages/web-react/AGENTS.md` | `packages/commercial/AGENTS.md` | `packages/gateway/AGENTS.md`
- **本地默认保命快门**：`npm run check:governance:fast` — 默认执行 **纯机械 `core` 门（0 LLM 调用）**（`security-sast`、`pg-migration-safety`、`agent-containers-sql`、`scheduler-wiring`、`no-weak-downgrade`、`context-static`、`incremental-hygiene`、`config-registry`、`hard-limits`、`ocp-protocol`、`route-sync`、`system-capability-parity`、`pool-behavior`；权威清单以 `scripts/run-governance-fast.ts` 为准，`ddl-audit-premerge` 及原治理/棘轮/A0/Steward/trailer 门已移入 `--legacy-all` 异步体检）；主干 CI 权威清单见 `.github/workflows/v5-ci.yml`（`docs/V5_CI.md`）。

## 4. 单主干、Worktree 与诊断只读边界（BLOCKING）

- **单主干 + 双环境发布轨 + 客户端独立 Tag 轨隔离**：
  - 全系统仅 1 条代码主干 `feat/v5-aurora-rewrite`（通过 `flavor` / `deployEnv` 硬锁与 `ConfigRegistry` 隔离）。
  - **`dogfood`（个人版 `v3-dev-sg`）**：宿主机目录沿用 `/opt/openclaude/openclaude-v5-selfhost`（已切 `feat/v5-aurora-rewrite`）；uid=3 容器开发 Worktree 必须基于 `origin/feat/v5-aurora-rewrite` 建在共享持久卷 `/home/agent/.openclaude/workspace/wt-<ticket>` + 暖 `dist-types`/`.tsc-cache`，禁 host 私有 `/opt/openclaude/wt-*`。
  - **`prod`（商业版 `kl-mirror`）**：物理目录 `/opt/openclaude/openclaude-v5-aurora`；个人版助手可按用户指令直接排查与操作 `kl-mirror`（无物理禁区），正式生产发布严守 `v5-release-queue.sh` + `scripts/deploy-v5.sh`（`--env=prod`）。
  - **桌面端 / 移动端**：`apps/desktop/**`（Win+macOS）与 `apps/mobile/**`（Capacitor）随单主干演进，app-only 改动禁入 V5 server 发布队列或 `scripts/deploy-v5.sh`，分别经 `desktop-v*` / `mobile-v*` Tag 触发 `.github/workflows/v5-desktop.yml` / `.github/workflows/v5-mobile.yml` 发布。
- **并发与工作树**：并行/主树脏时强制独立 git worktree；多会话触碰面有交集强制串行；不得覆盖他人改动；详细命令见 `CLAUDE.md`。
- **只读诊断红线**：「看下/啥问题/是否正常/先告诉根因」仅授权只读，禁部署、回退、重启或写生产数据；健康目标由 `deploy_state.active_slot` 推导；production mutation 唯一 owner 为持有官方 flock 且 lease fencing meta（`deploy_id`）+ invocation nonce 与 marker 匹配的进程，未证实 owner 保持只读。
- **`changelog.json`**：面向用户的 `releases[]` 发布公告由 boss 决定，AI 严禁擅改（`dogfood` 侧 `scripts/check-changelog-guard.ts` 为 advisory 非阻断；`prod` 正式发布保留强门核验）。

## 5. 用例卫生（BLOCKING，OCV5-343）

- 改动导致已有用例**过期**（行为有意变化）→ 同 PR 更新断言并写明依据；**无用**（功能删除/重复）→ 删除；断言仍正确 → 修产品，**严禁为凑绿放宽或删有效用例**。
- `npm run test:web-react` 必须 100% 全绿，「与基线相同、0 新增」不合格（受 `.github/workflows/v5-ci.yml` 守卫）。

## 6. 按需与 `prod` 高危红线审查规则（OCV5-1194 零阻断 LLM 门禁）

在单主干 `feat/v5-aurora-rewrite` 上，全链路**严禁阻断式 LLM 门禁**，`dogfood` 日常开发默认 **0 `auditor`**；仅在以下情形按本节执行：① 用户显式点名「审查/review/审计」；② **`prod`（`kl-mirror`）商业发布轨**触及 4 条生产红线（破坏性 DDL、计费/扣费、鉴权/多租户/密钥、核心发布）按 `docs/V5_DEV_PLAYBOOK.md` 要求审查（上限 1 轮非阻断核查清单，禁拉锯）：
1. **范围**：仅审本次 diff 及直接调用方/被调用方；既有老问题最多单行列入「非阻断」。
2. **严重度**：仅 **P0/P1**（正确性/崩溃/丢数/安全/计费/数据完整性/保命门被削弱或绕过）阻断；风格/命名/锦上添花测试一律 P2 非阻断。
3. **轮次记忆与上限**：第 2 轮起只核上轮 P0/P1 修复及新增 diff，不重提已定设计决定。`dogfood` 轨按需复核与单主干日常高危 T2 跨家族审计**硬上限 `1+1`**（1 轮首审 + 最多 1 轮增量复核，到上限由队长三判裁决，禁拉锯）；`prod` 商业发布轨按 `docs/V5_DEV_PLAYBOOK.md`（小改 1 轮、大改最多 3 轮）。
4. **用例卫生即 P1**：改行为未同 PR 同步过期用例或令 `npm run test:web-react` 变红，按 P1 报并给出失败用例名。
5. **固定输出**：无 P0/P1 仅首行 `APPROVED`（可选「非阻断:」单行列 P2；零问题直接通过是高质量结果，禁凑单）；有 P0/P1 首行 `REQUEST_CHANGES`，逐项 `[P0|P1] 文件:行 — 原因 — 复现(输入/状态 → 错误结果)`（无复现降为非阻断）；沙箱跑不了测试仅说明一次。
6. **写手反讨好与驳回权**：面对任何 review 意见须先按代码与测试实证逐条验真，有真实触发路径的缺陷才改；误报或无复现的过度防御直接凭实证驳回（不道歉、不盲改），审查员核对实证后接受、不打乒乓。
7. **统一调用**：`scripts/codex-review.sh --base <ref> --round <N> --max-rounds <M> [--prev <file>] [--decisions <file>] [--focus <msg>] -o <out>`。
