# P0 安全底座 v2.1 个人版 Dogfood 退出证据包

- **规格权威源**：[PLATFORM_PARITY_P0_V2_1_DECISIONS.md](./PLATFORM_PARITY_P0_V2_1_DECISIONS.md)（v2.1 冻结规格书）
- **适用环境**：个人版 `dogfood`（`v3-dev-sg`，单主干 `feat/v5-aurora-rewrite`，`flavor = dogfood`）
- **统筹工单 / 收口工单**：`OCV5-1313`（统筹）/ `OCV5-1331`（PR-6 终态退出门禁、全链路演练与证据包）
- **隔离红线声明**：本证据包所列全部门禁与故障演练均在**隔离副本与合成数据**（独立临时 PG 数据库 `useDedicatedTestDatabase` + 合成测试用户 + 临时密钥环 + 临时 SQLite 目录 + `SYNTH-CANARY-*` 合成哨兵）中机械执行；**零**修改现网用户权限、**零**触碰真实业务表、**零**使用真实密钥、**零**切断现网流量、**零**触碰商业版 `prod`、**零**削弱既有 CI/安全/成本门禁。

---

## 1. 6-PR 切片落地台账（PR-0 → PR-6）

| 切片 | PR / 状态 | 核心交付范围 | 现网 Dogfood 状态 |
|---|---|---|---|
| **PR-0** | `#1630`（已合） | 冻结规格书、[action-parity-inventory.json](../arch/action-parity-inventory.json)（4 面全量基线）、[action-parity-inventory.test.ts](../packages/commercial/src/__tests__/action-parity-inventory.test.ts)、[systemAssistantParityBaseline.test.ts](../packages/commercial/src/__tests__/systemAssistantParityBaseline.test.ts) | 已上线并只读核验 |
| **PR-1** | `#1640`（已合） | ToolBroker 不可变 `attempt` 绑定、三类独立延迟屏障、B3 续租禁领新权、B4 显式端口冲突拒与重绑失效、B5 正向 env 白名单与登录 profile 哨兵 | 已上线并只读核验 |
| **PR-2a** | `#1645`（已合） | PG 迁移（`authz_revocation_epochs` / `revoked_action_scopes` / `system_action_proposals` / `system_action_receipts` 兼容列）、兼容读端与 `ProposalKeyring` | 已上线并只读核验 |
| **PR-2b** | `#1649`（已合） | §2.4 全部 18 行撤权写点、10 字段不可变受理快照、`grant` 拆离、`cs.agent_id` 校验与 `requireOrgRole` `LIMIT 2` | 已上线并只读核验 |
| **PR-3** | `#1660`（已合） | [policyEngine.ts](../packages/commercial/src/auth/policyEngine.ts)、3 路权限/救援分离、全路径读回异步化、Native 去 `detail.previewHash` 依赖、`lookup-by-key` / `result` 与 V1/V2 协商 | 已上线并只读核验 |
| **PR-4** | `#1670`（已合） | PG `system_action_proposals` 唯一写权威、§3.5 8 段事务锁序、同连接审计 + 提交前确定回执（≤8 KiB UTF-8）、§3.4 `unknown` 收敛与独立安全开关/域级写熔断 | 已上线并只读核验 |
| **PR-5a** | `#1690`（已合） | [orgReadOperations.ts](../packages/commercial/src/system-assistant/orgReadOperations.ts)（`org.self.permissions` ≤512B）+ [readOnlyTx.ts](../packages/commercial/src/system-assistant/readOnlyTx.ts) + [readBounds.ts](../packages/commercial/src/system-assistant/readBounds.ts) + 30/30 L0 纯读取证 | 已上线（`rel-0d279436f-20261214-092742`） |
| **PR-5b** | `#1719`（已合） | 3 项首迁写卡片（`preferences.update` / `notifications.read-all` / `mcp.remote.create`）+ 20 项存量写全入 `legacyWriteAdapter` + 13 项静态 `low` 升档 + `admin.settings.update` 安全键黑名单 | 已上线（`rel-02ae2044e-20261214-124037`） |
| **PR-6** | 本 PR（`OCV5-1331`） | CI 增量强阻断 `npm run check:action-parity`、实线 `evaluateSystemPolicy` 独立期望拒绝表 + 谓词移除红灯反例、合成哨兵零泄漏扫描、S1 UI 未注册隔离反例、真实 PG 断流重启核销与回退下限演练、本证据包 | 经 CI 与自动搭车队列上线后完成只读核验 |

---

## 2. P0 8 条硬退出门槛登记与机械实证矩阵

以下逐条登记 [PLATFORM_PARITY_P0_V2_1_DECISIONS.md](./PLATFORM_PARITY_P0_V2_1_DECISIONS.md#72-p0-8-条硬退出门槛具名含-b4b5s1-启用态移出至-p1) 的全部 8 条硬门槛（负责人、正向/反例 Test ID、执行命令与环境、预期 DB/外部调用计数、失败归因、留存产物与回退下限）：

| # | 退出门槛名称 | 负责人 / 主责 PR | 正向与反例 Test 锚点 | 执行命令与隔离环境 | 预期 DB / 外部调用计数 | 失败归因与留存产物 | 回退下限 |
|---|---|---|---|---|---|---|---|
| **1** | **ToolBroker 轮次隔离闭合（含 B4/B5）** | `agent:main` / PR-1 | [toolBrokerP0ExitGate1.test.ts](../packages/gateway/src/__tests__/toolBrokerP0ExitGate1.test.ts)、[toolBrokerSystemHelpEnv.test.ts](../packages/gateway/src/__tests__/toolBrokerSystemHelpEnv.test.ts) | `tsx --test packages/gateway/src/__tests__/toolBrokerP0ExitGate1.test.ts packages/gateway/src/__tests__/toolBrokerSystemHelpEnv.test.ts`（隔离内存 Relay/Stub Master） | 跨 B 轮屏障 Master 业务调用 = `0`；B3 失败销毁计数归 `0`；B4/B5 拒绝外部副作用 = `0` | 轮次绑定漂移或 env 泄漏直接红灯；TAP 产物随 CI 留存 | 关闭未证代理路径，绝不恢复跨轮共享上下文文件 |
| **2** | **策略交集、正交组织与独立期望拒绝表** | `agent:main` / PR-2b、PR-3、PR-6 | [p0Pr3PolicyAndRescue.test.ts](../packages/commercial/src/__tests__/p0Pr3PolicyAndRescue.test.ts)、[p0Pr6ExitGatesAndCanary.test.ts](../packages/commercial/src/__tests__/p0Pr6ExitGatesAndCanary.test.ts)（Test #1） | `tsx --test packages/commercial/src/__tests__/p0Pr3PolicyAndRescue.test.ts packages/commercial/src/__tests__/p0Pr6ExitGatesAndCanary.test.ts`（纯内存零外部 IO） | 外部调用 = `0`；`agent_system_help` 宽于 `http_human` 违规 = `0`；治理自动决策 = `0` | 任何正交矩阵行或 `agent <= http` 违约即报告 `caseId` + `kind` | 维持 `evaluateSystemPolicy` 公共门；若异常开启 `OC_SYSTEM_ACTIONS_WRITE_KILL_SWITCH=1` |
| **3** | **双状态机、撤权写点与 3 路救援闭合** | `agent:main` / PR-2b、PR-3 | [p0Pr2bAdmissionAndGrant.test.ts](../packages/commercial/src/__tests__/p0Pr2bAdmissionAndGrant.test.ts)、[p0Pr2bRevocationWritePoints.integ.test.ts](../packages/commercial/src/__tests__/p0Pr2bRevocationWritePoints.integ.test.ts)、[p0Pr3RescueAndLookup.integ.test.ts](../packages/commercial/src/__tests__/p0Pr3RescueAndLookup.integ.test.ts) | `REQUIRE_TEST_DB=1 tsx --test --test-concurrency=1 packages/commercial/src/__tests__/p0Pr2bRevocationWritePoints.integ.test.ts packages/commercial/src/__tests__/p0Pr3RescueAndLookup.integ.test.ts`（临时 PG 库） | 撤权先于提交新效果 = `0`；跨会话/越权救援披露 = `0`；18 行写点全覆盖 | 任意撤权漏写或下架旧单无法核销即红灯；TAP + PG 事务日志留存 | 保留兼容读端与 3 路救援通道（不阻断 `result`/`lookup-by-key`/`deny`/`reconcile`） |
| **4** | **PG 唯一权威、事务锁序与禁止效果红线** | `agent:main` / PR-4、PR-5b | [p0Pr4PgAuthorityConcurrency.integ.test.ts](../packages/commercial/src/__tests__/p0Pr4PgAuthorityConcurrency.integ.test.ts)、[p0Pr4WriteControlsAndReceipts.test.ts](../packages/commercial/src/__tests__/p0Pr4WriteControlsAndReceipts.test.ts)、[p0Pr5bWritesConcurrencyAndGate.integ.test.ts](../packages/commercial/src/__tests__/p0Pr5bWritesConcurrencyAndGate.integ.test.ts) | `REQUIRE_TEST_DB=1 tsx --test --test-concurrency=1 packages/commercial/src/__tests__/p0Pr4PgAuthorityConcurrency.integ.test.ts packages/commercial/src/__tests__/p0Pr5bWritesConcurrencyAndGate.integ.test.ts`（临时 PG 库） | 双实例同业务键并发写：业务效果 = `1`、正回执 = `1`、同连接审计 = `1`、`40P01` 死锁 = `0`；MCP 配额超额 = `0`；§4.1 禁区效果 = `0` | 锁序冲突、配额超发或禁区放行即红灯；CI `pr-1` 分片留存 TAP | `OC_SYSTEM_ACTIONS_WRITE_KILL_SWITCH=1` 或域级 `OC_SYSTEM_ACTIONS_DISABLED_DOMAINS` 止血 |
| **5** | **L0 纯读、13 `low` 升档、23 写公共门与合成哨兵** | `agent:main` / PR-5a、PR-5b、PR-6 | [p0Pr5aOrgPermAndReadBounds.test.ts](../packages/commercial/src/__tests__/p0Pr5aOrgPermAndReadBounds.test.ts)、[p0Pr5aReadsL0ReadOnly.integ.test.ts](../packages/commercial/src/__tests__/p0Pr5aReadsL0ReadOnly.integ.test.ts)、[p0Pr5bWritesAndLegacyGate.test.ts](../packages/commercial/src/__tests__/p0Pr5bWritesAndLegacyGate.test.ts)、[p0Pr6ExitGatesAndCanary.test.ts](../packages/commercial/src/__tests__/p0Pr6ExitGatesAndCanary.test.ts)（Test #3） | `tsx --test packages/commercial/src/__tests__/p0Pr5aOrgPermAndReadBounds.test.ts packages/commercial/src/__tests__/p0Pr5bWritesAndLegacyGate.test.ts packages/commercial/src/__tests__/p0Pr6ExitGatesAndCanary.test.ts` + `REQUIRE_TEST_DB=1 ... p0Pr5aReadsL0ReadOnly.integ.test.ts` | 27 PG L0 读额外 `pool.connect()` = `0`、写语句 = `0`；3 非 PG 读 `ensureContainerReady` = `0`；`mcp.remote.create` 外部 HTTP 探针 = `0`；23 写中 `low` 档 = `0`；6 类合成哨兵跨 API/错误/预览/回执/告警泄漏 = `0` | 任一哨兵子串命中或静态 `low` 残留即红灯；测试报告留存 | `OC_SYSTEM_ACTIONS_DISABLED_OPS` 单动作关停或全局写开关止血 |
| **6** | **UI 最小隔离反例（S1 启用态已移 P1）** | `agent:main` / PR-0、PR-6 | [P0S1UnregisteredIsolation.test.tsx](../packages/web-react/src/components/iui/P0S1UnregisteredIsolation.test.tsx)、[SystemActionMarkdown.test.tsx](../packages/web-react/src/components/iui/SystemActionMarkdown.test.tsx)、[p0Pr6ExitGatesAndCanary.test.ts](../packages/commercial/src/__tests__/p0Pr6ExitGatesAndCanary.test.ts)（Test #4） | `(cd packages/web-react && ../../node_modules/.bin/vitest run src/components/iui/P0S1UnregisteredIsolation.test.tsx)` + `tsx --test packages/commercial/src/__tests__/p0Pr6ExitGatesAndCanary.test.ts`（隔离 jsdom + stubbed `fetch`，**不依赖** `ReadOnlySystemActionsBoundary`） | `InboundMessage` 与操作注册表 S1 字段/操作 = `0`；伪造/嵌套/实体编码/流式 `platform_handoff`、3 字段旁路、只读分享与切号场景交互控件 = `0`、`fetch` 网络调用 = `0`、偏好变更 = `0` | 任一 S1 块被渲染或触发请求即红灯；Vitest 输出留存 | S1 在 P0 保持彻底未注册状态（无开关可误开） |
| **7** | **3+1 兼容切片、首包丢失、V1/V2 与回退下限** | `agent:main` / PR-3、PR-4、PR-5b、PR-6 | [systemAssistantParityBaseline.test.ts](../packages/commercial/src/__tests__/systemAssistantParityBaseline.test.ts)、[p0Pr5bWritesAndLegacyGate.test.ts](../packages/commercial/src/__tests__/p0Pr5bWritesAndLegacyGate.test.ts)、[p0Pr6RecoveryAndRollbackDrill.integ.test.ts](../packages/commercial/src/__tests__/p0Pr6RecoveryAndRollbackDrill.integ.test.ts)（Drill 1 & 3） | `tsx --test packages/commercial/src/__tests__/systemAssistantParityBaseline.test.ts` + `REQUIRE_TEST_DB=1 tsx --test --test-concurrency=1 packages/commercial/src/__tests__/p0Pr6RecoveryAndRollbackDrill.integ.test.ts` | 回执 UTF-8 ≤ `8192` 字节且正常与 `reconcile` 逐字节一致；写熔断开启后 `result`/`lookup-by-key`/`deny`/epoch 写成功，新写拒绝 (`UNAVAILABLE`)；旧 SQLite 无绑定票 `challenge` 拒 (`LEGACY_TICKET_UNBOUND`) 业务效果 = `0` | 兼容差分漂移或回退后查证受阻即红灯；`pr-1` 分片留存 TAP | 回退下限 = 兼容读端 + 撤权写点 + `OC_SYSTEM_ACTIONS_PG_PROPOSALS=0`（保留 PG 查证/撤单/核销） |
| **8** | **动作级清单门禁、反例红灯与故障恢复演练** | `agent:main` / PR-0、PR-6 | [action-parity-inventory.test.ts](../packages/commercial/src/__tests__/action-parity-inventory.test.ts)、[p0Pr6ExitGatesAndCanary.test.ts](../packages/commercial/src/__tests__/p0Pr6ExitGatesAndCanary.test.ts)（Test #2）、[p0Pr6RecoveryAndRollbackDrill.integ.test.ts](../packages/commercial/src/__tests__/p0Pr6RecoveryAndRollbackDrill.integ.test.ts)（Drill 1/2/3） | `npm run check:action-parity`（已接入 [.github/workflows/v5-ci.yml](../.github/workflows/v5-ci.yml) `lint` 强阻断）+ `REQUIRE_TEST_DB=1 tsx --test --test-concurrency=1 packages/commercial/src/__tests__/p0Pr6RecoveryAndRollbackDrill.integ.test.ts` | 新增 `unresolved` = `0`、过期豁免 = `0`、幽灵 `operationId` = `0`；9 项必需安全谓词逐一移除均实测触发 `EXPECTED_DENY_BREACHED`、恢复后违约 = `0`；断流重启演练有回执核销 = `1` 效果/`1` 审计，无回执保持 `unknown` + P1 24h 告警（0 凭据泄漏） | 清单漂移、谓词移除未红灯或重启丢回执即阻断 CI；产物随 `lint` 与 `pr-1` 留存 | 门禁纯机械只读；运行时回退通过写开关与兼容读端下限实现 |

---

## 3. CI 增量强阻断与治理门接线核对

1. **动作清单增量阻断门**：[package.json](../package.json) 新增 `check:action-parity`，并同步接入 [.github/workflows/v5-ci.yml](../.github/workflows/v5-ci.yml) `lint` 必跑任务与 `check:v5` 链；`npm run check:ci-parity` 机械核对本地与 CI 门集合完全一致（零削弱既有门禁）。
2. **真实 PG 集成演练纳入 PR 门**：[p0Pr6RecoveryAndRollbackDrill.integ.test.ts](../packages/commercial/src/__tests__/p0Pr6RecoveryAndRollbackDrill.integ.test.ts) 已登记至 [.github/integ-tiers/pr-1.txt](../.github/integ-tiers/pr-1.txt)（`min-tests: 442`），并同步通过 `npm run lint:integ-tiers` 与 [.github/scripts/integ-shard-budget.test.ts](../.github/scripts/integ-shard-budget.test.ts)。
3. **零阻断 LLM 门禁**：全部 8 条硬门槛与 CI 阻断步骤均为纯机械验证（`0` 自动 LLM 门禁、`0` 外部付费探针）。

---

## 4. 吞吐实测口径披露（D2 诚实口径）

按 [PLATFORM_PARITY_P0_V2_1_DECISIONS.md](./PLATFORM_PARITY_P0_V2_1_DECISIONS.md#73-dogfood个人版-vs-production商业版独立放行边界) D2 口径，本阶段仅据已完成切片披露实测交付范围，不外推未试点的跨域复杂度：

| 能力类别 | P0 阶段实测状态 | 说明 |
|---|---|---|
| **L0 纯读能力**（`org.self.permissions` + 29 项存量读） | **已完成并机械验证**（30/30） | 单连接 PG `BEGIN READ ONLY` 或非 PG 端口替身零写/零容器拉起；输出严格受字节与字符清洗边界约束 |
| **单连接 PG 写能力**（3 项首迁写卡片 + 20 项存量写公共门） | **已完成并机械验证**（23/23） | 全量 0 `low` 档，统一过公共策略门、撤权 epoch 校验、同连接业务审计与 ≤8 KiB UTF-8 确定回执 |
| **跨系统异步命令 / 容器业务写（P2-B）** | **`unknown`** | P0 硬禁区（效果数恒为 `0`），待 P2-B Outbox/Inbox 试点后实测评估 |
| **支付 / 提现 / 资金流转写（P2-C）** | **`unknown`** | P0 硬禁区（效果数恒为 `0`），待 P2-C 不可变收款方 + 整数分 + 二人复核试点后实测评估 |
| **特权外发 / 外部通道配对写（P3）** | **`unknown`** | P0 硬禁区（含 `alerts.channel.test` 与 `chat-apps` 配对），待 P3 独立试点后实测评估 |

---

## 5. 个人版 Dogfood vs 商业版 Production（`prod`）独立放行边界（§7.3）

> **强制声明：个人版 Dogfood 全部 8 条 P0 硬退出门槛机械通过，绝不自动授予商业版 `prod` 放行权。**

- **个人版 Dogfood（`v3-dev-sg`）**：满足本证据包 8 条硬退出门槛 + PR-6 合并上线后只读健康核验，即可宣布个人版 P0 底座完成并具备启动 **P1 准入评审**的客观前提（治理域仍严格限于 UID 3 观测既有审批卡，严禁 Agent 代批）。
- **商业版 `prod`（`kl-mirror`）独立放行前置**（须另行完成并获独立人工变更审批签字，本 PR 零触碰 `prod`）：
  1. 多租户 / 跨组织正交权限与 ABA 负例差分矩阵专项验收；
  2. 商业套餐（含 `org-max`/`org-ultra`）与模型显式 `deny` 优先一致性核验；
  3. 合成哨兵全链路零泄漏扫描复验；
  4. 商业版双实例跨连接并发与 `unknown` 人工 2h SLA 演练；
  5. 独立域级写熔断开关实测（停写不断查证/撤销/对账）+ 商业版独立变更审批签字。
