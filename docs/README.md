# OpenClaude V5 全仓文档总导航地图

> **定位与单一事实源（SSoT）声明（2026-12-24 校准）**：
> - **单主干**：全系统统一为 `feat/v5-aurora-rewrite`，双环境隔离规则见 [`CLAUDE.md`](../CLAUDE.md)，30 秒改码路由见 [`AGENTS.md`](../AGENTS.md)。
> - **工程手册 SSoT**：`dogfood`（个人版 `v3-dev-sg`）权威归 [`docs/V5_SELFHOST_PLAYBOOK.md`](V5_SELFHOST_PLAYBOOK.md)；`prod`（商业版 `kl-mirror`）权威归 [`docs/V5_DEV_PLAYBOOK.md`](V5_DEV_PLAYBOOK.md)；CI 矩阵权威归 [`docs/V5_CI.md`](V5_CI.md) 与 `.github/workflows/v5-ci.yml`；容器运行时助手行为红线归持久卷 `/home/agent/.openclaude/agents/main/CLAUDE.md` 与 `action-policy.yaml`。
> - **视觉色板 SSoT**：前端现行视觉色板以 [`packages/web-react/src/styles.css`](../packages/web-react/src/styles.css) 为唯一事实源——**中性灰白（浅色）/ 深石墨（暗色）+ 蓝强调色**（阅读历史暖纸/陶土设计草稿时切勿被旧色板带偏）。
> - **归档原则**：被源码、测试、CI 或活跃治理手册引用的历史路径保留原位并在下表标明用途；明确已完成且零代码硬引用的历史计划、交接与审计已归档至 [`docs/archive/`](archive/README.md)。

---

## 1. 架构与协议契约

| 文档 / 目录 | 说明 |
|---|---|
| [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) | **V5 全景架构总览（2026-12）**：四进程作用域、前后端分层与核心子系统 |
| [`docs/architecture/V6_PROTOCOL_SPEC.md`](architecture/V6_PROTOCOL_SPEC.md) | **OpenClaude V6.2 协议先行总规范（OCP-01 ~ OCP-08，SSoT）**，对应 `packages/protocol/src/ocp/` |
| [`arch/README.md`](../arch/README.md) | 分层架构声明（`arch/modules.json`）与历史棘轮基线说明 |
| [`docs/ADR-001-web-ui-tech-route.md`](ADR-001-web-ui-tech-route.md) | ADR-001：Web UI 技术路线（React + Vite） |
| [`docs/PLATFORM_PARITY_P0_V2_1_DECISIONS.md`](PLATFORM_PARITY_P0_V2_1_DECISIONS.md) | 全平台能力补齐 · P0 安全底座 v2.1 拍板冻结规格书（代码/测试引用） |
| [`docs/V5_MODEL_AUTHORITY_PLAN.md`](V5_MODEL_AUTHORITY_PLAN.md) | 模型执行权威（`ModelExecutionCatalog` 与 seed model 声明化，代码/迁移引用） |
| [`docs/V5_RUNTIME_HOTCFG_PLAN.md`](V5_RUNTIME_HOTCFG_PLAN.md) | Runtime 镜像内容上移与平台热生效发布轴设计（脚本/代码引用） |
| [`docs/B6B7_ACCOUNT_SLOT_LEASE_DESIGN.md`](B6B7_ACCOUNT_SLOT_LEASE_DESIGN.md) | 账号池 per-slot 租约与 TTL reaper 设计（代码引用） |
| [`docs/ARCH_P2B_FUND_ENTRY_GATES.md`](ARCH_P2B_FUND_ENTRY_GATES.md) | P2b 资金与入口双门设计与证据矩阵（集成测试引用） |
| [`docs/CODEX_REQUEST_USER_INPUT_SCHEMA.md`](CODEX_REQUEST_USER_INPUT_SCHEMA.md) | Codex `requestUserInput` 协议字段取证参考 |
| [`docs/ccb-telemetry-refactor-plan.md`](ccb-telemetry-refactor-plan.md) | CCB → Gateway Telemetry 通道重构契约（代码/测试引用） |
| [`docs/plugin-authoring.md`](plugin-authoring.md) | V5 插件开发与清单契约（`packages/protocol/src/pluginManifest.ts` 引用） |
| [`docs/V5_ROADMAP_2026H2.md`](V5_ROADMAP_2026H2.md) | V5 商业版 2026 H2 演进路线（历史 2026-07 快照，头部含 2026-12 现状说明） |

---

## 2. 工程规范、CI 与发布手册

| 文档 / 目录 | 说明 |
|---|---|
| [`docs/V5_SELFHOST_PLAYBOOK.md`](V5_SELFHOST_PLAYBOOK.md) | **`dogfood`（个人版 `v3-dev-sg`）权威开发、门禁与快发总手册** |
| [`docs/V5_DEV_PLAYBOOK.md`](V5_DEV_PLAYBOOK.md) | **`prod`（商业版 `kl-mirror`）权威开发、问题定位与蓝绿发布手册** |
| [`docs/V5_CI.md`](V5_CI.md) | V5 CI 回归自动化权威清单（与 `scripts/check-ci-parity.ts` 强绑定，勿擅改 job 表结构） |
| [`docs/V5_BUILD_POOL.md`](V5_BUILD_POOL.md) | 个人版隔离编译预检池（`scripts/v5-build-pool.py`，OCV5-1466） |
| [`docs/V5_COMMERCIAL_FAST_PATH.md`](V5_COMMERCIAL_FAST_PATH.md) | 商业版快速发布流程与边界（OCV5-1456） |
| [`docs/V5_BATCH_VALIDATION_SCOPE.md`](V5_BATCH_VALIDATION_SCOPE.md) | 商业版分批验证范围声明 |
| [`docs/V5_MUTATION_ADMISSION_BOOTSTRAP.md`](V5_MUTATION_ADMISSION_BOOTSTRAP.md) | 生产变更准入与首次安装前置条件 |
| [`docs/V5_SELFHOST_PREWARM.md`](V5_SELFHOST_PREWARM.md) | Selfhost tip 产物预热（P1） |
| [`docs/V5_SELFHOST_CHAT_INGRESS.md`](V5_SELFHOST_CHAT_INGRESS.md) | 个人版浏览器聊天长连接平滑切换（OCV5-1330） |
| [`docs/V5_SELFHOST_EGRESS_DRAIN.md`](V5_SELFHOST_EGRESS_DRAIN.md) | 个人版双槽出口旧请求排空（OCV5-1330） |
| [`docs/V5_SELFHOST_PREVIEW_RESUME.md`](V5_SELFHOST_PREVIEW_RESUME.md) | 个人版网页预览主槽退出后的恢复（OCV5-1330） |
| [`docs/V5_SELFHOST_VOLUME_CONTINUITY.md`](V5_SELFHOST_VOLUME_CONTINUITY.md) | 个人版宿主故障时的本地卷保护（OCV5-1330） |
| [`docs/V5_TURN_GENERATIONS.md`](V5_TURN_GENERATIONS.md) | 个人版用户容器在途升级与代际隔离（OCV5-1302） |
| [`docs/V5_IMAGE_HANDOFF.md`](V5_IMAGE_HANDOFF.md) | 个人版基础镜像与运行包交接（OCV5-1311 / 1330） |
| [`docs/V5_DEVICE_TEST_CHECKLIST.md`](V5_DEVICE_TEST_CHECKLIST.md) | 前端上线后真机回归检查清单 |
| [`docs/hotfix-deploy-checklist.md`](hotfix-deploy-checklist.md) | 商业版紧急 Hotfix 检查清单 |
| [`docs/verification/`](verification/OCV5-522-antigravity-sync-tools.md) | 专项验证记录（如 Antigravity 同步工具验证） |

---

## 3. 前端与 UI 设计规范

> **提醒**：现行视觉色板以 [`packages/web-react/src/styles.css`](../packages/web-react/src/styles.css) 的**中性灰白 / 深石墨 + 蓝强调色**为准；`docs/DESIGN.md` 与 `docs/UI_DESIGN_SYSTEM.md` 同步校准由独立工单推进。

| 文档 / 目录 | 说明 |
|---|---|
| [`docs/UI_DESIGN_SYSTEM.md`](UI_DESIGN_SYSTEM.md) | V5 UI/UX 设计系统与 6 层静态硬门禁宪章 |
| [`docs/DESIGN.md`](DESIGN.md) | 视觉工艺与交互质感宪章（色板以 `styles.css` 为准） |
| [`packages/web-react/AGENTS.md`](../packages/web-react/AGENTS.md) | `web-react` 前端包级技术不变量（含滚动单 writer、弹窗嵌套与测试规范） |
| [`docs/V5_WEB_CODEX_DESKTOP_ALIGNMENT.md`](V5_WEB_CODEX_DESKTOP_ALIGNMENT.md) | V5 Web 产品区与桌面形态对齐方案 |
| [`docs/design/`](design/) | 前端与 OpenUI / 实时流渲染专项设计（含 Turn Finalize、可见预提交、OpenUI 系列设计稿） |
| [`docs/V5_TUTORIAL_CASE_ISSUES.md`](V5_TUTORIAL_CASE_ISSUES.md) | 场景教程验证与问题台账 |
| [`docs/audit/`](audit/SUMMARY.md) | 前端 A11y、UI 视觉、路由与交互专项审计台账 |

---

## 4. 端侧、远端车道、桌面与移动

| 文档 / 目录 | 说明 |
|---|---|
| [`docs/V5_WINDOWS_DESKTOP.md`](V5_WINDOWS_DESKTOP.md) | **Clarvy Desktop（Windows + macOS）权威架构、安全、本机模式与发布规范** |
| [`apps/desktop/README.md`](../apps/desktop/README.md) | 桌面端壳工程结构、本机工作区隔离与构建/冒烟命令 |
| [`apps/mobile/README.md`](../apps/mobile/README.md) | Capacitor 移动端一期壳、原生认证通道与 `mobile-v*` Tag 轨 |
| [`apps/android/README.md`](../apps/android/README.md) | 纯原生 Android 客户端（`com.clarvy.android`）目录与离线构建说明 |
| [`apps/harmony/README.md`](../apps/harmony/README.md) | 纯原生 HarmonyOS NEXT 客户端（`com.clarvy.harmony`）目录与离线构建说明 |
| [`docs/desktop-virtual-container.md`](desktop-virtual-container.md) | 桌面虚拟容器运维说明 |
| [`docs/agent-remote/`](agent-remote/) | 远端 Codex 节点与 Master 契约、上线运维手册及阶段设计 |
| [`docs/remote-pool/`](remote-pool/acp-driver-survey.md) | 远端执行池与 ACP 驱动调研 |
| [`docs/ocv5-415-antigravity-cli.md`](ocv5-415-antigravity-cli.md) | Antigravity CLI 接入调研与适配方案（代码引用） |
| [`docs/antigravity-large-history-resume.md`](antigravity-large-history-resume.md) | Antigravity 大历史恢复观测故障与兼容说明（Dockerfile 引用） |

---

## 5. 运维、监控与排障 Runbook

| 文档 / 目录 | 说明 |
|---|---|
| [`docs/V5_MONITORING.md`](V5_MONITORING.md) | V5 监控告警最小集、企微推送与日报口径（`v5-monitor.sh` / `v5-daily-check.sh` 引用） |
| [`docs/backup-restore-runbook.md`](backup-restore-runbook.md) | PostgreSQL 自动备份与演练恢复 Runbook |
| [`docs/runbooks/v5-selfhost-host-memory.md`](runbooks/v5-selfhost-host-memory.md) | 个人版宿主机内存与容器压力排障 Runbook |
| [`docs/v5-ccb-account-antiban-runbook.md`](v5-ccb-account-antiban-runbook.md) | Claude 订阅号反封运维手册 |
| [`docs/BOX_FAILURE_DIAGNOSTICS.md`](BOX_FAILURE_DIAGNOSTICS.md) | Box 运行态故障诊断指南 |
| [`docs/ocv5-box-claude-profiles.md`](ocv5-box-claude-profiles.md) | Box Claude Code 多账号 Profile 设计与运维 |
| [`docs/ocv5-box-interactive/`](ocv5-box-interactive/OPERATIONS.md) | Box 交互式探针、运维手册与行为对齐说明 |
| [`docs/ops/`](ops/) | 宿主排障 RCA、Lease 会话回调、并行门禁压测、Turn 诊断与中转运维记录 |
| [`docs/operations/selfhost-coordinator-handoff.md`](operations/selfhost-coordinator-handoff.md) | Selfhost 协调者运维交接说明 |
| [`docs/selfheal/`](selfheal/RELEASE_DRILLS.md) | 自愈运维演练、日常反馈、G8 回放、问题卡审阅与自进化周报 |
| [`docs/T1254U_FLASH_QUOTA_REPAIR.md`](T1254U_FLASH_QUOTA_REPAIR.md) | Flash 识图与月赠额度结清记录（`V5_DEV_PLAYBOOK.md` 引用） |
| [`docs/T1660U_KNOWLEDGE_PLANET_SETUP.md`](T1660U_KNOWLEDGE_PLANET_SETUP.md) | 知识星球授权排障收尾记录（`V5_DEV_PLAYBOOK.md` 引用） |
| [`docs/audit-file-toctou.md`](audit-file-toctou.md) | `node-agent` `/files` TOCTOU 安全防御审计（Go/TS 源码引用） |
| [`docs/V5_GITHUB_EGRESS_PLAN.md`](V5_GITHUB_EGRESS_PLAN.md) | 容器 GitHub Egress 直连封堵方案（Dockerfile 引用） |

---

## 6. 活跃 RFC、专项设计与子系统目录

| 文档 / 目录 | 说明 |
|---|---|
| [`docs/rfcs/`](rfcs/) | V5 关键 RFC（双 Master Cohort、持久化 Turn 分发、Sessions PG 权威、自愈运维） |
| [`docs/V5_PROMPT_QUEUE_RFC.md`](V5_PROMPT_QUEUE_RFC.md) | 服务端提示词队列与中途插话 RFC |
| [`docs/V5_SKILL_EVOLUTION_RFC_2026-07-02.md`](V5_SKILL_EVOLUTION_RFC_2026-07-02.md) | Skill 自我进化机制 RFC |
| [`docs/v5-team-run-refactor-design.md`](v5-team-run-refactor-design.md) | 团队模式服务端一等实体化与前端团队 UI 设计 |
| [`docs/ASSISTANT_CONTEXT.md`](ASSISTANT_CONTEXT.md) & [`docs/ASSISTANT_CONTINUITY.md`](ASSISTANT_CONTINUITY.md) | 个人助理按任务恢复上下文与巡查/决策/执行/证明分层（OCV5-1341） |
| [`docs/selfhost-system-assistant/`](selfhost-system-assistant/) | 系统助手权威读视图、通知审批与项目正式视图设计 |
| [`docs/system-assistant-control-worker.md`](system-assistant-control-worker.md) / [`system-assistant-state-reader.md`](system-assistant-state-reader.md) / [`system-assistant-generation-prototype.md`](system-assistant-generation-prototype.md) | 系统助手惰性画像 worker、state-only 读取器与生成原型 |
| [`docs/ocv5-1206-flow-media-rollout.md`](ocv5-1206-flow-media-rollout.md) | Google Flow 接入与商业版上线审批单（`flow-bridge/README.md` 引用） |
| [`docs/ocv5-561-muse-media-design.md`](ocv5-561-muse-media-design.md) & [`ocv5-561-muse-media-plan.md`](ocv5-561-muse-media-plan.md) | Muse 图片/视频桥接协议与实施方案（`muse/protocol.ts` 引用） |
| [`docs/ocv5-750-muse-box-exec.md`](ocv5-750-muse-box-exec.md) / [`t1654u-muse-retry.md`](t1654u-muse-retry.md) / [`t1657u-muse-durable-queue.md`](t1657u-muse-durable-queue.md) | Muse Box Exec 第二后端、重试策略与持久队列设计 |
| [`docs/ocv5-591-media-studio-backend-plan.md`](ocv5-591-media-studio-backend-plan.md) 等媒体工坊系列（含 `ocv5-591-a2-*` 与 [`ocv5-593-media-studio-ui-plan.md`](ocv5-593-media-studio-ui-plan.md)） | 媒体工坊后端核心、Provider 注册表、导演编排器、质检批注、合成与前端方案（迁移/代码引用） |
| [`docs/ocv5-289-box-model-api-architecture.md`](ocv5-289-box-model-api-architecture.md) | Box Claude CLI 作为内部 Messages 模型 API 的架构说明 |
| [`docs/ocv5-424-pool-policy.md`](ocv5-424-pool-policy.md) & [`ocv5-424-user-affinity.md`](ocv5-424-user-affinity.md) | 账号池调度盘点与用户级亲和策略（迁移/代码引用） |
| [`docs/commercial-admin-backlog.md`](commercial-admin-backlog.md) | 商业版 Admin 后台能力清单（代码引用） |
| [`docs/research-agent/`](research-agent/) | 科研智能体实施计划与状态 |
| [`docs/plans/`](plans/) | 专项工单方案目录（含 TTFT 优化、插件重构、公共站点与模型切换成本分析等） |
| [`docs/ttft/`](ttft/) & [`docs/reports/`](reports/) | TTFT 缓存验证证据与错误目录分析报告 |

---

## 7. 历史归档与原位保留的旧目录

| 目录 / 文件 | 状态说明 |
|---|---|
| [`docs/archive/README.md`](archive/README.md) | **历史归档总索引**：按 `v3/`、`plans/`、`handoffs/`、`audits/`、`incidents/` 分类存放已完成或被取代的历史文档及原路径映射 |
| [`docs/v3/`](v3/) | **v3 历史设计目录（原位保留）**：目录内 10/13 份文档被 `packages/commercial` 迁移 SQL、源码或测试注释引用（如 `02-DEVELOPMENT-PLAN.md`、`wechat-broker-design.md`、`R7-volume-gcs-backup-plan.md`），故保留原位不动，仅作历史溯源参考 |
| `docs/V3_*_PLAN_2026-05-*.md`（4 份）与 [`docs/V3_S12e_PLAN_2026-05-11.md`](V3_S12e_PLAN_2026-05-11.md) | **代码注释引用的 v3 历史方案（原位保留）**：`V3_ANTHROPIC_PROXY_SPLIT_PLAN`、`V3_CC_EXTERNAL_ENDPOINT_PLAN`、`V3_CC_EXTERNAL_ENDPOINT_PHASE5_PLAN`、`V3_PHASE6_ACCOUNT_UUID_ANCHOR_PLAN`、`V3_S12e_PLAN` 均被现有源码/测试/迁移引用，保留原位防断链 |
| [`docs/wip/`](wip/) | **仅保留 2 份被代码/测试引用的历史草稿**：`fixb-per-segment-row-id-PLAN.md`（测试引用）与 `v5-codex-telemetry-block.md`（Dockerfile 引用）；其余无引用草稿已归档至 `docs/archive/plans/` |
