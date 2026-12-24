# `docs/archive/` — 历史文档归档索引

本目录存放**已完成历史使命**、**已被后续架构/手册取代**且**无代码/测试/CI 硬引用**的历史计划、审计、交接与故障记录。所有文件均通过 `git mv` 保留完整 Git 历史，**不代表当前线上状态或现行工程规范**。

> **当前活跃文档入口**：见 [`docs/README.md`](../README.md)（全仓文档总导航）、[`docs/ARCHITECTURE.md`](../ARCHITECTURE.md)（V5 架构总览）、[`docs/V5_SELFHOST_PLAYBOOK.md`](../V5_SELFHOST_PLAYBOOK.md)（`dogfood` 权威手册）与 [`docs/V5_DEV_PLAYBOOK.md`](../V5_DEV_PLAYBOOK.md)（`prod` 权威手册）。

---

## 一、2026-12-24 归档批次（OCV5-1580，共 41 份）

本批次先全局扫描全仓 `scripts/`、`.github/`、`packages/`、`apps/`、`deploy/`、`arch/` 与活跃治理文档的硬引用，仅迁移零代码/CI/活跃治理硬引用的历史文档。

### 1. `docs/archive/v3/` — 早期 v3 过渡期方案与规划（7 份）

| 归档路径 | 原路径（历史） | 归档说明 |
|---|---|---|
| [`v3/V3_REFACTOR_PHASE0_2026-05-10.md`](v3/V3_REFACTOR_PHASE0_2026-05-10.md) | docs/V3_REFACTOR_PHASE0_2026-05-10.md | 2026-05 v3 商业版架构体检 Phase 0 报告 |
| [`v3/V3_S12a_PLAN_2026-05-10.md`](v3/V3_S12a_PLAN_2026-05-10.md) | docs/V3_S12a_PLAN_2026-05-10.md | 2026-05 v3 TS 错误清零与 project references 计划 |
| [`v3/V3_S3_PLAN_2026-05-10.md`](v3/V3_S3_PLAN_2026-05-10.md) | docs/V3_S3_PLAN_2026-05-10.md | 2026-05 v3 `http/admin.ts` 拆分计划 |
| [`v3/v3-file-return-spec-r6.md`](v3/v3-file-return-spec-r6.md) | docs/v3-file-return-spec-r6.md | 早期 v3 容器→用户文件下载通道方案 rev 6 |
| [`v3/v3-team-mode-usability-plan-2026-06-12.md`](v3/v3-team-mode-usability-plan-2026-06-12.md) | docs/v3-team-mode-usability-plan-2026-06-12.md | 2026-06 v3 团队模式易用性计划表 |
| [`v3/CONSISTENCY_FIELDIZATION_PLAN.md`](v3/CONSISTENCY_FIELDIZATION_PLAN.md) | docs/CONSISTENCY_FIELDIZATION_PLAN.md | 早期 v3 前后端消息一致性根治计划 |
| [`v3/observability-plan-v2.md`](v3/observability-plan-v2.md) | docs/observability-plan-v2.md | 早期 v3 Observability 改进计划 v2.3 |

### 2. `docs/archive/plans/` — 已完成/已取代的历史方案与一次性验收（23 份）

| 归档路径 | 原路径（历史） | 归档说明 |
|---|---|---|
| [`plans/2026-10-p8-merge-queue-gate-receipts-plan.md`](plans/2026-10-p8-merge-queue-gate-receipts-plan.md) | PLAN.md（仓根） | 2026-10 `feat/v5-selfhost` P8 合并队列门回执草案（单主干统一后已过时） |
| [`plans/AGENT-EVOLUTION-PLAN.md`](plans/AGENT-EVOLUTION-PLAN.md) | docs/AGENT-EVOLUTION-PLAN.md | 早期通用 AI 智能体进化路线图草案 |
| [`plans/ARCH_PILOT_TURN_EGRESS_BILLING.md`](plans/ARCH_PILOT_TURN_EGRESS_BILLING.md) | docs/ARCH_PILOT_TURN_EGRESS_BILLING.md | 个人版对话回合→egress→计费试点方案 |
| [`plans/MOBILE_STREAM_DURABILITY_PLAN.md`](plans/MOBILE_STREAM_DURABILITY_PLAN.md) | docs/MOBILE_STREAM_DURABILITY_PLAN.md | 移动端切后台断流 Phase 0 修复计划 |
| [`plans/OCV5-121-QUEUED-CONSUMER.md`](plans/OCV5-121-QUEUED-CONSUMER.md) | docs/OCV5-121-QUEUED-CONSUMER.md | OCV5-121 队列消费者取消方案（R1） |
| [`plans/OCV5-496-OBSERVABILITY.md`](plans/OCV5-496-OBSERVABILITY.md) | docs/OCV5-496-OBSERVABILITY.md | OCV5-496 个人版耗时观测记录 |
| [`plans/OCV5-496-PREWARM.md`](plans/OCV5-496-PREWARM.md) | docs/OCV5-496-PREWARM.md | OCV5-496 提前唤醒与无推理预热方案 |
| [`plans/OCV5_521_COMMERCIAL_RELEASE_POLICY.md`](plans/OCV5_521_COMMERCIAL_RELEASE_POLICY.md) | docs/OCV5_521_COMMERCIAL_RELEASE_POLICY.md | OCV5-521 商业版发布失败策略专项记录 |
| [`plans/OCV5_521_RELEASE_POLICY.md`](plans/OCV5_521_RELEASE_POLICY.md) | docs/OCV5_521_RELEASE_POLICY.md | OCV5-521 单列车发布失败策略专项记录 |
| [`plans/OPENVIKING_P0.md`](plans/OPENVIKING_P0.md) | docs/OPENVIKING_P0.md | OCV5-618 OpenViking P0 契约方案 |
| [`plans/PLAN-OCV5-513.md`](plans/PLAN-OCV5-513.md) | docs/PLAN-OCV5-513.md | OCV5-513 个人版切流空闲检查方案 |
| [`plans/PLAN-OCV5-577.md`](plans/PLAN-OCV5-577.md) | docs/PLAN-OCV5-577.md | OCV5-577 个人版经验分享实施方案 |
| [`plans/SKILL_EVOLUTION_IMPL_PLAN.md`](plans/SKILL_EVOLUTION_IMPL_PLAN.md) | docs/SKILL_EVOLUTION_IMPL_PLAN.md | `feat/v5-skill-evolution` 工作树实施计划 |
| [`plans/ocv5-291-box-latency-resume-plan.md`](plans/ocv5-291-box-latency-resume-plan.md) | docs/ocv5-291-box-latency-resume-plan.md | OCV5-291 Box 延迟与原生恢复计划 |
| [`plans/ocv5-291-box-parallel-paid-acceptance.md`](plans/ocv5-291-box-parallel-paid-acceptance.md) | docs/ocv5-291-box-parallel-paid-acceptance.md | OCV5-291 双 Box 付费进程一次性验收 |
| [`plans/ocv5-291-box-parallel-plan.md`](plans/ocv5-291-box-parallel-plan.md) | docs/ocv5-291-box-parallel-plan.md | OCV5-291 Box Opus 多会话并行方案 |
| [`plans/ocv5-291-real-box-third-turn-acceptance.md`](plans/ocv5-291-real-box-third-turn-acceptance.md) | docs/ocv5-291-real-box-third-turn-acceptance.md | OCV5-291 Box 原生恢复一次性验收记录 |
| [`plans/ocv5-587-image-model-allowlist-plan.md`](plans/ocv5-587-image-model-allowlist-plan.md) | docs/ocv5-587-image-model-allowlist-plan.md | OCV5-587 codex relay 图片型号白名单方案 |
| [`plans/ocv5-588-studio-compose-sandbox-plan.md`](plans/ocv5-588-studio-compose-sandbox-plan.md) | docs/ocv5-588-studio-compose-sandbox-plan.md | OCV5-588 媒体工坊 ffmpeg 合成沙箱一次性 PR 方案 |
| [`plans/ocv5-589-minimax-media-voice-plan.md`](plans/ocv5-589-minimax-media-voice-plan.md) | docs/ocv5-589-minimax-media-voice-plan.md | OCV5-589 MiniMax 媒体 key 隔离与语音方案 |
| [`plans/wip-first-paint-latency-PLAN.md`](plans/wip-first-paint-latency-PLAN.md) | docs/wip/first-paint-latency-PLAN.md | 历史首字延迟优化 WIP 方案 |
| [`plans/wip-v5-codex-oauth-egress-frames.md`](plans/wip-v5-codex-oauth-egress-frames.md) | docs/wip/v5-codex-oauth-egress-frames.md | 历史 Codex OAuth Egress 帧草稿 |
| [`plans/wip-v5-engine-adapter-PLAN.md`](plans/wip-v5-engine-adapter-PLAN.md) | docs/wip/v5-engine-adapter-PLAN.md | 历史 Engine 适配层与 Codex 重接入 WIP 实施计划 |

### 3. `docs/archive/handoffs/` — 已完成阶段性交接与退出证据包（4 份）

| 归档路径 | 原路径（历史） | 归档说明 |
|---|---|---|
| [`handoffs/P3-HANDOFF.md`](handoffs/P3-HANDOFF.md) | docs/P3-HANDOFF.md | 2026-07 双 Master + Cohort 切流阶段性交接 |
| [`handoffs/SELFHEAL-HANDOFF.md`](handoffs/SELFHEAL-HANDOFF.md) | docs/SELFHEAL-HANDOFF.md | 2026-07 v5 自愈运维体系阶段性交接 |
| [`handoffs/V5_MODEL_AUTHORITY_HANDOFF.md`](handoffs/V5_MODEL_AUTHORITY_HANDOFF.md) | docs/V5_MODEL_AUTHORITY_HANDOFF.md | 2026-07 v5 模型执行权威上线交接 |
| [`handoffs/P0_DOGFOOD_EXIT_EVIDENCE_PACK.md`](handoffs/P0_DOGFOOD_EXIT_EVIDENCE_PACK.md) | docs/P0_DOGFOOD_EXIT_EVIDENCE_PACK.md | P0 安全底座 v2.1 个人版 Dogfood 退出证据包 |

### 4. `docs/archive/audits/` — 历史一次性审计与盘点（4 份）

| 归档路径 | 原路径（历史） | 归档说明 |
|---|---|---|
| [`audits/AUDIT_REMEDIATION_PLAN_2026-06-14.md`](audits/AUDIT_REMEDIATION_PLAN_2026-06-14.md) | docs/AUDIT_REMEDIATION_PLAN_2026-06-14.md | 2026-06-14 v3 商业版五路审计整改计划 |
| [`audits/A1_TURN_LIFECYCLE_DESIGN.md`](audits/A1_TURN_LIFECYCLE_DESIGN.md) | docs/A1_TURN_LIFECYCLE_DESIGN.md | 上述 2026-06-14 审计整改 A1 配套设计稿 |
| [`audits/UX_AUDIT_2026-07-16.md`](audits/UX_AUDIT_2026-07-16.md) | docs/UX_AUDIT_2026-07-16.md | 2026-07-16 v5 商业版 UX 审计台账 |
| [`audits/V5_AUTO_DREAM_FINDINGS.md`](audits/V5_AUTO_DREAM_FINDINGS.md) | docs/V5_AUTO_DREAM_FINDINGS.md | 2026-10 OCV5-392 个人版 Auto-Dream 现状盘点 |

### 5. `docs/archive/incidents/` — 已完成一次性止血/下线与根治记录（3 份）

| 归档路径 | 原路径（历史） | 归档说明 |
|---|---|---|
| [`incidents/OCV5-713-GROK-PAUSE.md`](incidents/OCV5-713-GROK-PAUSE.md) | docs/OCV5-713-GROK-PAUSE.md | OCV5-713 个人版 Grok 临时撤出记录（后续已正式退役） |
| [`incidents/OCV5-713-ROLLBACK-COMPAT.md`](incidents/OCV5-713-ROLLBACK-COMPAT.md) | docs/OCV5-713-ROLLBACK-COMPAT.md | OCV5-713 配套模型策略版本回滚兼容说明 |
| [`incidents/antigravity-delivery-rootfix.md`](incidents/antigravity-delivery-rootfix.md) | docs/antigravity-delivery-rootfix.md | 2026-11 Antigravity 终态投递与中继恢复一次性根治记录 |

---

## 二、早期归档批次（2026-05-23，保留原位）

- [`AUDIT_REMEDIATION_TASKS_2026-04-11.md`](AUDIT_REMEDIATION_TASKS_2026-04-11.md) — 2026-04-11 个人版（45.32 master）安全审计 16 项任务（历史完成度记录见 [`v3/V3_REFACTOR_PHASE0_2026-05-10.md`](v3/V3_REFACTOR_PHASE0_2026-05-10.md)）。
- [`AUDIT_REMEDIATION_TASKS_2026-04-25.md`](AUDIT_REMEDIATION_TASKS_2026-04-25.md) — 2026-04-25 个人版后续安全审计任务。
- [`CCB_ASSISTANT_REFACTOR_PLAN_2026-04-12.md`](CCB_ASSISTANT_REFACTOR_PLAN_2026-04-12.md) — 2026-04-12 CCB 集成与早期个人版重构计划。

---

## 三、未迁入归档、保留原位的历史路径说明

- **`docs/v3/`**：13 份文档中有 10 份被 `packages/commercial` 迁移 SQL、Go/TS 源码或测试直接引用，保留原位以维持代码注释与测试溯源零断链。
- **`docs/wip/`**：仅保留 `fixb-per-segment-row-id-PLAN.md`（测试引用）与 `v5-codex-telemetry-block.md`（Dockerfile 引用）两份文件，其余无引用草稿已归档至 `docs/archive/plans/`。
- **`docs/V3_*_PLAN_2026-05-*.md` 与 `docs/V3_S12e_PLAN_2026-05-11.md`**：被现有 `packages/commercial` / `packages/gateway` 源码或测试引用，保留原位。
