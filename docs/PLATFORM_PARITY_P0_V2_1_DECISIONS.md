# 全平台能力补齐方案 · P0 安全底座 v2.1 拍板冻结规格书

> **文档状态**：已拍板冻结（v2.1 正式执行基线；取代旧版 `plan-platform-capability-parity-p0-v2.md` 中全部待决项与冲突表述）  
> **基准代码树**：`wt-p0-pr0-baseline`（主干 `feat/v5-aurora-rewrite` 提交 `3eb03341d`，已包含 PR #1622 合入提交 `a96de1ac1`）  
> **口径说明**：本文档中所有“闭合”仅指**设计决策冻结可执行**，**不等同于已开发或测试通过**；§7.2 八条硬退出门槛为 **P0 退出条件而非开工条件**，PR-0（只读基线取证、清单骨架与契约冻结）可立即落地。  
> **仓内路径约定**：本文档中所有源码链接均以仓库根目录的相对路径定位（在 `docs/` 下使用 `../` 前缀），禁止使用本机绝对路径 URI。

---

## 0. 拍板总览（一页主表）

下表汇总全部获批拍板项（**4 项核心决策 D-C1–D-C4**、**2 项范围瘦身 S1–S2**、**5 份实施前契约 W1–W5**），全面回应独立架构复审提出的 `4 critical / 5 warning / 2 suggestion`：

| 编号 | 决策主题 | 拍板冻结口径（唯一权威） | 主责 PR | 对应退出门 |
|---|---|---|---|---|
| **D-C1** | 轮次授权单元 & PR #1622 差额 | PR #1622 已合入主干（`a96de1ac1`），PR-1 **仅补剩余差额、不重写 Broker**；冻结「进程可复用、每轮业务权不可复用」；受理点绑定不可变 `attempt`、`inFlight` 先于注册、审批返回再验；**B4/B5 正式并入退出门 #1**；B6 补齐三类生命周期跨 B 轮独立延迟屏障 | PR-1 | #1 |
| **D-C2** | 独立 PG 撤权世代表 & 完整写点清册 | PG 新建 `authz_revocation_epochs`（用户/持久成员墓碑/组织全局/会话 Agent 四代次）与 `revoked_action_scopes`，保留 `model_security_epoch`；受理权威固定 10 字段不可变快照；区分 `billing_enabled`、`billing_delegate` 与有效资格；落实完整 18 行撤权写点清册（同事务 + ABA 证明） | PR-2a/2b | #2、#3 |
| **D-C3** | 新提案迁 PG 唯一权威 + 首次响应丢失 + 未知收敛 + 锁序 | **新提案整体迁入 PG（`system_action_proposals` 唯一权威表）**，覆盖状态、密钥环加密密封参数、challenge、claim、owner/lease 栅栏、`UNIQUE (user_id, idempotency_key)` 与同连接审计/正回执；旧 `ledger.sqlite` 仅双读单写排空旧单；分离两种摘要；新增 `lookup-by-key` / `result --request-id <key>`；严禁靠超时/余额猜 `unknown` 失败；统一 8 段事务锁序与配额串行 | PR-2a、PR-3、PR-4 | #3、#4、#7 |
| **D-C4** | 禁止效果白名单 + 3+1 卡片 + 13 `low` + 23 写处置 | P0 新代办路径对外发（含 `alerts.channel.test` 全档）、容器写、支付/提现、治理代审批一律 fail-closed 拒绝；`admin.users.adjust-credits` 单列决策（不纳入新代办直通/扩域，保留既有显式人工高危审批并加等价保护）；冻结 **3+1 具名卡片**（`preferences.update` / `notifications.read-all` / `mcp.remote.create` + 唯一新 L0 读 `org.self.permissions`）；纠偏 3 处错误 ID 并逐项裁决全部 13 项静态 `low` 与 23 项存量写 | PR-3、PR-5a/5b | #4、#5、#7 |
| **S1** | 移出 UI 3 字段 5 包运行旁路 | 移出 v2 §5.3 跨 5 包运行时接线，P0 不采不传不消费，仅保留协议样例与「未注册→无传输/无渲染/无网络」反例测试；opt-in 接线、显式附件、双验真 `platform_handoff`、AdminCopilot 预填扩充统一进 **P1** | PR-0、PR-6 | #6（启用态移 P1） |
| **S2** | 不建空壳 `ContainerProxyAdapter` | P0 不建无调用方的纯读适配器接口，仅书面锁定「严禁容器业务写、现有观察态禁拉起 `ensureContainerReady`」红线；容器异步写 Outbox/Inbox 留 **P2-B** | PR-0、PR-4 | #4、#5 |
| **W1–W5** | 状态机/兼容/预算/刷新/门禁契约 | W1 沿用 `prepared` 证据 + `failed` 安全码 + 3 路救援分离 + 修 Native `detail.previewHash` 依赖；W2 读写分离 `CapabilitySpec` + 同步→异步清册 + V1/V2 8 组合协商；W3 对齐 3+1 具名卡片；W4 回执 ≤8 KiB UTF-8 预算 + 提交前确定回执 + 单标签「已观察、当前身份且已完成」刷新；W5 动作级清单基线 + 独立期望拒绝表 + 谓词移除反例红灯 | PR-0、PR-3、PR-4、PR-5a/5b、PR-6 | #3、#6、#7、#8 |

---

## 1. D-C1：轮次授权单元与 PR #1622 差额边界

### 1.1 实时代码基线事实（`wt-p0-pr0-baseline` 实核）

PR #1622 已合入主干 `feat/v5-aurora-rewrite`（`a96de1ac1`），ToolBroker 的独占 attempt 文件、owner 比较 map、纯能力指纹探测、实时端口覆盖、基础 env 清洗与双轮测试骨架均已在树中存在。**PR-1 严禁重写整套 Broker**，仅针对下表核实出的剩余差额精准补齐，并将 **B4、B5 正式并入退出门 #1**。

### 1.2 B1–B6 现状与 PR-1 精准差额矩阵

| 条款 | `wt-p0-pr0-baseline` 已有实现（实核锚点） | PR-1 必须补齐的差额与冻结决策 |
|---|---|---|
| **B1 存活任务禁权 & 路径边界** | [toolBrokerLocalTools.ts](../packages/gateway/src/toolBrokerLocalTools.ts#L578-L585) 仅给 `ephemeral_turn` 注入 `systemHelpContextFile`；[systemHelpRelay.ts](../packages/gateway/src/systemHelpRelay.ts#L64-L100) 创建并按绑定清理 `attempt-${nonce}.json`；[server.ts](../packages/gateway/src/server.ts#L558) 接入 `activeSystemHelpAttemptContextFile` | 1. **受支持引擎清单显式冻结**：仅经 ToolBroker 绑定已验 `attempt` 的引擎路径获准投影 System Help 环境；<br>2. **遗留共享文件退出边界**：[systemHelpRelay.ts](../packages/gateway/src/systemHelpRelay.ts#L34-L42)（及 L69–79）仍同步写共享 `contextFile(sessionKey)`，[sessionSubmit.ts](../packages/gateway/src/sessionSubmit.ts#L1099)（注：较旧基线 L1092 移至 **L1099**）与 [antigravityPlatform.ts](../packages/gateway/src/engine/antigravityPlatform.ts#L765-L801) 仍引用该路径。PR-1 须列明常驻/非 Broker 引擎各自切换时机，对无可信轮次关联的路径**直接禁止投影**（禁止回落共享文件）；<br>3. **同 UID 信任边界**：P0 **不重做受限 broker RPC**，在规格中明确记录「同 UID 恶意 shell 互读 `0600` 活跃 attempt 文件属当前信任边界外」，并禁止向任何无可信关联路径投影凭据文件。 |
| **B2 授权来源唯一性 & 竞态防覆盖** | [toolBrokerLocalTools.ts](../packages/gateway/src/toolBrokerLocalTools.ts#L81-L106) `CallScopedOwnerMap` 按 owner 比较删除、无 `turnId` 兜底；[toolBrokerRuntime.ts](../packages/gateway/src/toolBrokerRuntime.ts#L118) 与 [L409-L458](../packages/gateway/src/toolBrokerRuntime.ts#L409-L458) 隔离 `direct/remote`；[L667-L690](../packages/gateway/src/toolBrokerRuntime.ts#L667-L690) 执行前重验 `verifyGrantActive` | 1. **注册顺序修正**：当前 [toolBrokerRuntime.ts](../packages/gateway/src/toolBrokerRuntime.ts#L608-L616) 对 `byCallKey` 与 `activeCallWorkspaceCwd` 的注册早于 [execEnv/toolBroker.ts](../packages/gateway/src/execEnv/toolBroker.ts#L1042-L1058) 的 `inFlight` 预占。PR-1 调整为 **`inFlight` 预占成功后再注册 `byCallKey`/`cwd`**，避免重复 `callId` 污染或泄漏；<br>2. **不可变 `attempt` 绑定**：当前 [toolBrokerLocalTools.ts](../packages/gateway/src/toolBrokerLocalTools.ts#L184-L198) 在执行期仍按 `sessionKey` 现查最新 `attempt`。改为在**可信受理点绑定不可变 `attempt` 引用**，禁止执行时按 `sessionKey` 取最新值；<br>3. **审批返回再验**：挂起审批恢复执行前必须二次核验所绑 `attempt` 与 grant 仍为原轮且活跃，证明晚到调用不跟随新轮次。 |
| **B3 热复用与每轮业务权分离** | [projectionReuse.ts](../packages/gateway/src/engine/antigravity/projectionReuse.ts#L57-L72) 纯能力指纹探测；[L133-L141](../packages/gateway/src/engine/antigravity/projectionReuse.ts#L133-L141) 续租失败返 `false`；[toolBrokerRuntime.ts](../packages/gateway/src/toolBrokerRuntime.ts#L384-L393) 异常回滚 `issued.revoke()` | 1. **核心原则冻结**：「**进程可复用，每轮业务权不可复用**」——`renewBrokerTokens` 续租本身**仅维持传输/进程通道，不可领新业务授权**；纠偏 [toolBrokerSystemHelpEnv.test.ts](../packages/gateway/src/__tests__/toolBrokerSystemHelpEnv.test.ts#L1069-L1119) 对“续租后新调用成功”的误读（该用例仅为新调用正例，不能替代旧调用失效反例）；<br>2. **补齐三类必测证据**：① 旧请求跨轮排队到达时被拒；② 续租失败后投影被**实际销毁**（而非仅返回 `false`）；③ 全程调用/刷新/销毁计数闭环归零。 |
| **B4 权威监听端口（正式并入门 #1）** | [server.ts](../packages/gateway/src/server.ts#L546-L549) 与 [toolBrokerLocalTools.ts](../packages/gateway/src/toolBrokerLocalTools.ts#L154-L167) 优先取实时监听端口 | 1. **区分配置提示与显式权威冲突**：非权威默认配置提示可由实时监听端口覆盖；但检测到**显式权威端口冲突**时直接拒绝，不再静默覆盖；<br>2. **未就绪不签发 & 重绑失效旧引用**：监听未就绪前禁止签发 System Help 投影；端口重绑后立即使旧引用失效，并同步更新对应单测期望。 |
| **B5 环境正向白名单（正式并入门 #1）** | [toolBrokerLocalTools.ts](../packages/gateway/src/toolBrokerLocalTools.ts#L33-L41)、[L266-L305](../packages/gateway/src/toolBrokerLocalTools.ts#L266-L305) 及 [L632-L640](../packages/gateway/src/toolBrokerLocalTools.ts#L632-L640) 统一 `oc_bash`/`oc_grep` 构造器 | 1. **黑名单改正向白名单**：将当前“遍历 `baseToolEnv` 后排除 `SENSITIVE_BROKER_TOOL_ENV_KEYS`”改为**显式正向允许列表**，未列键一律不透传；<br>2. **登录 shell 与合成 profile 哨兵**：[toolBrokerBashJobs.ts](../packages/gateway/src/toolBrokerBashJobs.ts#L45-L65) 仍使用 `/bin/bash -lc` 恢复 `PATH`，新增**未列环境变量键拒绝、不可解析身份拒绝、合成登录 profile 哨兵**三类断言，确保不泄漏网关/容器凭据。 |
| **B6 真实 Relay 双轮隔离矩阵** | [toolBrokerSystemHelpEnv.test.ts](../packages/gateway/src/__tests__/toolBrokerSystemHelpEnv.test.ts#L326-L510) 已含 `ephemeral_turn` 跨 B 轮失败与同轮 `wait` 正例，但 `managed_job`/`daemon_service` 仅在 A 轮验证 | 补齐 **`ephemeral_turn`、`managed_job`、`daemon_service` 三类独立延迟屏障全部跨 B 轮活跃期**验证 + 旧审批跨轮拒绝 + 无 bootstrap 委派/重试/销毁/重启矩阵；**分别统计 `refresh`、业务执行、拒绝次数**，且同轮 B 必须有成功正例（禁止通过全局关死调用取绿）。 |

---

## 2. D-C2：独立 PG 撤权世代、不可变受理快照与完整撤权写点清册

### 2.1 PG 撤权世代表与撤销作用域表（新迁移，时间戳单调大于 `20261212003000`）

保留 [0143_model_catalog.sql](../packages/commercial/src/db/migrations/0143_model_catalog.sql#L115-L151) 的 `model_security_epoch` **仅用于模型安全世代**。新增两张独立 PG 表作为账号/组织/会话授权撤权的唯一权威：

1. **`authz_revocation_epochs`**（按 `(scope_kind, scope_id)` 持久化，**永不物理删除行，防 ABA 世代回退**）：
   - `user_authz_epoch`：`scope_kind = 'user'`, `scope_id = '<userId>'`，覆盖角色升降、封禁/解封/注销、改密、设备解绑、盗用全用户撤权；
   - `org_membership_epoch`：`scope_kind = 'org_membership'`, `scope_id = '<orgId>:<userId>'`——**持久墓碑设计**，彻底解决 [0111_init_orgs.sql](../packages/commercial/src/db/migrations/0111_init_orgs.sql#L50) 主键 `(org_id, user_id)` 无 `membership_id` 且 [memberships.ts](../packages/commercial/src/org/memberships.ts#L429) 直接 `DELETE` 导致的“移出再重入丢世代”缺陷；
   - `org_global_epoch`：`scope_kind = 'org'`, `scope_id = '<orgId>'`，覆盖组织暂停/解散/恢复（暂停→恢复必须递增，防止旧提案复活）；
   - `session_agent_epoch`：`scope_kind = 'session'`, `scope_id = '<sessionId>'`，与 `agent_epoch` 统一口径，仅实际 Agent 切换或会话软删递增，普通消息保存不变。
   - **缺行语义**：新用户/新成员/新会话在受理写点初始化为 `epoch = 1`；鉴权查询遇到缺行或请求未携带 epoch 一律 **fail-closed 拒绝写入**（严禁用回填 `0` 给旧单补授权）。
2. **`revoked_action_scopes`**（细粒度不可逆撤销屏障）：
   - **稳定键格式（主键 `scope_key`）**：`dispatch:<dispatchId>`、`family:<familyId>`、`device:<deviceId>`、`session:<sessionId>`、`org:<orgId>`、`membership:<orgId>:<userId>`、`user:<userId>`；
   - **写入者**：仅 Master 授权写服务（认证/组织/会话/Dispatch Reconciler 同事务写入）；
   - **字段**：`(scope_key TEXT PRIMARY KEY, revoked_at TIMESTAMPTZ NOT NULL, reason TEXT NOT NULL, actor_id BIGINT, expires_at TIMESTAMPTZ NOT NULL)`；
   - **保留与 GC 策略**：保留期 ≥ `max(bootstrap_ttl=13h, proposal_max_ttl=7d) + 24h` 宽限（默认 8 天），由后台按 `expires_at < NOW()` 分批清理；历史提案超出 `proposal_max_ttl` 自身已 `expired`，GC 不导致旧单复活。

### 2.2 不可变受理快照与命令授权分级

依据 [connectionDispatch.ts](../packages/commercial/src/ws/bridge/connectionDispatch.ts#L532-L545) → [helpBridge.ts](../packages/commercial/src/system-assistant/helpBridge.ts#L10-L33) → [helpGrant.ts](../packages/commercial/src/system-assistant/helpGrant.ts#L3-L91) 签发链，以及 [internalHttp.ts](../packages/commercial/src/system-assistant/internalHttp.ts#L17-L56) `refresh` 仅接收 `bootstrap` 的现状，确立以下硬规则：

1. **受理权威固定 10 字段不可变快照**（签入不可篡改 `bootstrap` 并绑定 Master 不可变受理记录）：
   ```ts
   interface AdmissionAuthzSnapshot {
     source: 'interactive_main' | 'subagent' | 'swarm_readonly' | 'delegate' | 'browser_direct'
     execMode: 'interactive' | 'subagent' | 'swarm_readonly' | 'delegate'
     allowedKinds: readonly ('catalog' | 'describe' | 'read' | 'prepare' | 'apply' | 'result' | 'lookup-by-key')[]
     actorRoleCap: 'user' | 'admin'
     orgScopeCap: { orgId: string; orgRoleCap: 'member' | 'admin' | 'owner'; canManageBillingCap: boolean } | null
     userAuthzEpoch: string
     orgMembershipEpoch: string | null
     orgGlobalEpoch: string | null
     sessionAgentEpoch: string
     containerGeneration: string // 独立于 containerId 与 turn_dispatches.lease_epoch 的容器实例代次
   }
   ```
2. **重签与降权铁律**：
   - `refresh`（[internalHttp.ts](../packages/commercial/src/system-assistant/internalHttp.ts#L43-L56)）必须核对当前库内 4 个 epoch 与 `model_security_epoch`、`revoked_action_scopes`、`turn_dispatches` 未终止/未 fence、`cs.agent_id = td.agent_id`（修复 [helpActor.ts](../packages/commercial/src/system-assistant/helpActor.ts#L18-L24) 漏校验）；
   - **重签/刷新严禁按用户最新角色重建旧上限**：新签 grant 的权限严格受 `当前实时权限 ∩ 受理快照上限` 约束；
   - **命令逐项归类授权**：不再把 `read_prepare`（[helpGrant.ts](../packages/commercial/src/system-assistant/helpGrant.ts#L20)、[L64](../packages/commercial/src/system-assistant/helpGrant.ts#L64)）混用于 `apply`；按 `source/execMode` 硬映射 `allowedKinds`：
     - `interactive_main`：按策略允许 `catalog / describe / read / prepare / apply(仅 L1 白名单) / result / lookup-by-key`；
     - `swarm_readonly`：至多 `catalog / describe / read / result / lookup-by-key`（禁 `prepare`/`apply`）；
     - `subagent` / `delegate`：**默认全拒绝**（除非未来显式收窄授权，P0 一律不签写与提案权）；
     - 无可信 `source`：一律**不签发** `bootstrap` 或 `grant`。
   - **缺代次 / 旧票无上限 / 不可证容器换代**：任何一项不满足一律 **fail-closed 禁写**（`containerId` 与 `lease_epoch` 不自动等同于 `containerGeneration`）。

### 2.3 正交组织权限口径纠偏（严禁混用三字段）

依据 [requireOrgRole.ts](../packages/commercial/src/org/requireOrgRole.ts#L59-L90)、[0118_org_billing_controls.sql](../packages/commercial/src/db/migrations/0118_org_billing_controls.sql#L26-L34) 与 [invoicesRoutes.ts](../packages/commercial/src/http/org/invoicesRoutes.ts#L209-L213)，彻底废除 v2 §2.2 中将 `org.billingEnabled` 混为一谈的写法，强制区分三者：

- **`org_memberships.billing_enabled`**（消费开关）：该成员是否被允许消费组织额度（成员级字段，非 `orgs` 表字段）；
- **`org_memberships.billing_delegate`**（原始委派位）：组织 Owner 显式授予该成员的财务委派原始布尔位；
- **`canManageBilling`（有效计费管理资格）**：派生值 `orgRole === 'owner' || billingDelegate === true`（`owner` 恒有计费管理权，不改写原始 `billing_delegate` 位；未获委派的 `admin` 仅可按策略读账单概览、不可提交计费写；获委派的 `member` 不可继承 `admin` 权限）。
- **单活严格校验**：移除 [requireOrgRole.ts](../packages/commercial/src/org/requireOrgRole.ts#L63) 的 `LIMIT 1` 盲区——改为查最多 2 行（`LIMIT 2`）：0 条活跃组织 → fail-closed 拒绝；`>= 2` 条活跃组织 → **立即 fail-closed 拒绝并触发 P0 级安全告警**。

### 2.4 完整撤权写点清册表（`wt-p0-pr0-baseline` 源码实核）

以下清册覆盖全仓账号、登录族、设备、组织/成员、会话与 Dispatch 全部真实写点。采用**统一写服务辅助函数**（`bumpAuthzEpochInTx` / `recordRevokedScopeInTx`），任何旁路写点在未接入本清册前严禁开放对应业务域的代办写：

| # | 权威事件 | 真实源码文件:行号（实核） | 触发 / 不触发判定 | Epoch / Scope 键 | 同事务 Runner | 锁序（遵守 §3.5） | ABA 证明测试 | 负责 PR |
|---|---|---|---|---|---|---|---|---|
| 1 | 管理员改用户角色（`patch.role` 实际变化） | [admin/users.ts](../packages/commercial/src/admin/users.ts#L633-L711)（写 L669，当前仅 L682 封禁撤 refresh，改 role 未撤） | **触发**（仅 `b.role !== a.role` 时；幂等同值不误触发） | `user_authz_epoch(uid)++`；并视策略撤销旧 `refresh_tokens` | `adminPatchUser` 现有 `tx(client)` | `lockRefreshUsers(uid)` → `epochs(uid)` → `users(uid)` → `refresh_tokens` | `admin→user→admin` 后旧提案/旧 bootstrap 仍被拒 | PR-2b |
| 2 | 管理员封禁 / 停用 / 软删 / 解封用户（`patch.status` 变化） | [admin/users.ts](../packages/commercial/src/admin/users.ts#L645-L686) | **触发**（`active→suspended/deleted` 与 `suspended→active` 均递增，防解封复活旧票） | `user_authz_epoch(uid)++` + `user:<uid>` | `adminPatchUser` 现有 `tx(client)` | `lockRefreshUsers(uid)` → `epochs(uid)` → `users(uid)` → `refresh_tokens` | `active→suspended→active` 后封禁前提案 `Invalidated` | PR-2b |
| 3 | 管理员空 patch 或仅改 `email_verified` | [admin/users.ts](../packages/commercial/src/admin/users.ts#L633-L638)、[L695-L698](../packages/commercial/src/admin/users.ts#L695-L698)；[auth/verify.ts](../packages/commercial/src/auth/verify.ts#L257) | **不触发**（不降权、不改认证因子） | 无 | — | — | 验证正常邮箱校验不误杀在途提案 | PR-2b |
| 4 | 用户重置 / 修改密码 | [auth/verify.ts](../packages/commercial/src/auth/verify.ts#L733-L771) | **触发**（与 L757 改密、L768 撤全量 `refresh_tokens` 同事务） | `user_authz_epoch(uid)++` + `user:<uid>` | `verify.ts` 现有 `tx(client)` | `lockRefreshUsers(uid)` → `epochs(uid)` → `users(uid)` → `refresh_tokens` | 改密后旧会话 bootstrap 与改密前提案失效 | PR-2b |
| 5 | 校验登录 / 密码登录 / 社交登录替换旧会话 | [auth/verify.ts](../packages/commercial/src/auth/verify.ts#L602-L640)；[auth/login.ts](../packages/commercial/src/auth/login.ts#L360-L364)；[auth/socialLogin.ts](../packages/commercial/src/auth/socialLogin.ts#L432-L435) | **条件触发**（仅当吊销被替换旧家族时记旧 `family:<fid>`；新登录本身不误杀其他活跃家族） | `revoked_action_scopes: family:<oldFid>` | 各自现有 `tx(client)` | `lockRefreshUsers(uid)` → `lockRefreshFamily` → `refresh_tokens` → `revoked_action_scopes` | 被替换旧家族再 confirm 被拒，新家族不受影响 | PR-2b |
| 6 | Refresh Token 正常轮换（`rotated`）与并发宽限补发（`reissued`） | [auth/login.ts](../packages/commercial/src/auth/login.ts#L660-L699)、[L732-L758](../packages/commercial/src/auth/login.ts#L732-L758) | **不触发**（正常换票与多 Tab 宽限竞态不得误杀已制备提案） | 无 | — | 沿用 [refreshFamilyLock.ts](../packages/commercial/src/auth/refreshFamilyLock.ts#L28-L78) | 正常 refresh 轮换后在途 `prepared` 提案仍可确认 | PR-2b |
| 7 | Refresh Token 盗用检测（`theft` 家族级大撤权） | [auth/login.ts](../packages/commercial/src/auth/login.ts#L701-L716) | **触发**（高危安全事件，同事务封禁该家族并递增用户代次） | `user_authz_epoch(uid)++` + `family:<fid>` | `login.ts` 现有 `tx(client)` | `lockRefreshUsers(uid)` → `lockRefreshFamily` → `epochs(uid)` → `refresh_tokens` → `revoked_action_scopes` | `theft` 触发后该家族与历史提案全失效 | PR-2b |
| 8 | 用户显式登出（`logout`） | [auth/login.ts](../packages/commercial/src/auth/login.ts#L845-L866) | **触发**（记录被登出家族；仅当提案冻结来源绑定该家族或选择全用户失效策略时拦截） | `revoked_action_scopes: family:<fid>` | `login.ts` 现有 `tx(client)` | `lockRefreshMutationForTokenHash` → `refresh_tokens` → `revoked_action_scopes` | 登出后同家族旧确认凭据被拒 | PR-2b |
| 9 | 桌面设备解绑（`user_revoke`） | [http/desktopEnroll.ts](../packages/commercial/src/http/desktopEnroll.ts#L629-L660)（L644 撤设备、L648 容器 `vanished`） | **触发**（吊销设备绑定并防该设备旧确认凭据复用） | `user_authz_epoch(uid)++` + `device:<deviceId>` | `desktopEnroll.ts` 现有 `tx(client)` | `epochs(uid)` → `desktop_devices` → `agent_containers` → `revoked_action_scopes` | 解绑设备后旧设备签名 challenge/confirm 必拒 | PR-2b |
| 10 | 创建组织（插入首个 Owner） | [org/orgs.ts](../packages/commercial/src/org/orgs.ts#L116) | **触发**（初始化或递增持久成员代次） | `org_membership_epoch(orgId:uid)++`、`org_global_epoch(orgId)=1` | `orgs.ts` 建组织 `tx(client)` | `epochs(uid)` → `orgs` → `org_memberships` | 无组织旧单不因新建组织获得组织权限 | PR-2b |
| 11 | 组织状态变更（`active↔suspended`、`deleted` 批量 suspend） | [org/orgs.ts](../packages/commercial/src/org/orgs.ts#L304-L328)、[L594](../packages/commercial/src/org/orgs.ts#L594) | **触发**（`patch.status` 实际变化即触发；仅改 `name`/`maxMembers` **不触发**） | `org_global_epoch(orgId)++`；`deleted` 时同步 `org:<orgId>` | `orgs.ts` 现有 `tx(client)` | `orgs` → `epochs(org)` → `org_memberships` → `revoked_action_scopes` | `active→suspended→active` 后暂停前组织提案仍被拒 | PR-2b |
| 12 | 组织成员属性变更（`org_role`/`status`/`billing_delegate`/`billing_enabled`） | [org/memberships.ts](../packages/commercial/src/org/memberships.ts#L374-L400) | **条件触发**：`org_role`/`status`/`billing_delegate`/`billing_enabled` 任一实际变化**触发**；仅调整 `monthly_org_budget` 不改变角色/委派但涉及额度策略时按需记入版本 CAS（默认触发 `org_membership_epoch` 以防越额） | `org_membership_epoch(orgId:uid)++` | `memberships.ts` 现有 `tx(client)` | `epochs(org:uid)` → `orgs` → `org_memberships` | 撤 `billing_delegate` 再重授（ABA）后旧提案必拒 | PR-2b |
| 13 | 移出组织成员（`DELETE FROM org_memberships`） | [org/memberships.ts](../packages/commercial/src/org/memberships.ts#L406-L432) | **触发**（递增独立表墓碑，**严禁删除 `authz_revocation_epochs` 对应行**） | `org_membership_epoch(orgId:uid)++` + `membership:<orgId>:<uid>` | `memberships.ts` 现有 `tx(client)` | `epochs(org:uid)` → `orgs` → `org_memberships` → `revoked_action_scopes` | 移出再重邀入同组织（`A→∅→A`）旧提案因 epoch 递增必拒 | PR-2b |
| 14 | 转让组织 Owner（`transferOwner` 双方改角色） | [org/memberships.ts](../packages/commercial/src/org/memberships.ts#L438-L475)（L467 降旧、L472 升新） | **触发**（同时影响旧 Owner 降权与新 Owner 提权，防旧提案借提权放大） | 双方 `org_membership_epoch(orgId:u1)++`、`org_membership_epoch(orgId:u2)++` | `memberships.ts` 现有 `tx(client)` | 按 `user_id::bigint` **升序**锁 `epochs`/`org_memberships` 双方 → `orgs` | 旧 Owner 降权后提案失效；新 Owner 升权前旧提案不得借 Owner 权放大 | PR-2b |
| 15 | 接受组织邀请 / 跨组织切换（旧组织 suspend + 新组织 INSERT） | [org/invitations.ts](../packages/commercial/src/org/invitations.ts#L451-L456)、[L548-L561](../packages/commercial/src/org/invitations.ts#L548-L561) | **触发**（覆盖退甲入乙与重入甲组织） | 旧组织 `org_membership_epoch(oldOrg:uid)++` + 新组织 `org_membership_epoch(newOrg:uid)++` | `invitations.ts` 现有 `tx(client)` | `epochs(uid)` → 按 `org_id` 升序锁 `orgs`/`org_memberships` | 退甲入乙再退乙回甲（`A→B→A`）后甲组织旧单仍失效 | PR-2b |
| 16 | 会话创建 / 普通保存 / 软删 / Agent 绑定 | [pgDispatchAdmissionStore.ts](../packages/commercial/src/db/sessions/pgDispatchAdmissionStore.ts#L23)；[pgSessionClaimAndMetaStore.ts](../packages/commercial/src/db/sessions/pgSessionClaimAndMetaStore.ts#L38-L63)、[L321](../packages/commercial/src/db/sessions/pgSessionClaimAndMetaStore.ts#L321)；[helpActor.ts](../packages/commercial/src/system-assistant/helpActor.ts#L18-L24) | 核实全仓无独立 `UPDATE client_sessions SET agent_id` 写点。普通消息保存（L321）**不触发**；会话软删（L58–63）及 upsert 实际变更 `agent_id`（L42 `OLD.agent_id IS DISTINCT FROM EXCLUDED.agent_id`）**触发**；`helpActor.ts:18` 补 `AND cs.agent_id = td.agent_id` | `session_agent_epoch(sid)++` + 软删时 `session:<sid>` | 各自 PG `tx(client)` | `epochs(sid)` → `client_sessions` | 切 Agent 或删会话后旧 dispatch/提案失效；普通发消息不误杀提案 | PR-2b |
| 17 | Turn Dispatch 正常完成 | [0170_durable_turn_dispatch.sql](../packages/commercial/src/db/migrations/0170_durable_turn_dispatch.sql#L21-L44) | **不触发异步提案失效**（仅结束状态机 A 在线轮次，不误杀用户稍后点击确认的 `prepared` 提案） | 无（仅在线轮次自然终结） | — | — | 原 turn 正常结束后用户点确认仍成功 | PR-2b |
| 18 | Turn Dispatch 取消 / 强制中止 / Producer Fence / 容器换代 | [turnDispatchReconciler.ts](../packages/commercial/src/dispatch/turnDispatchReconciler.ts#L852-L858) | **触发**（在线 `apply` 立即拒绝；待确认提案按取消语义标记 `Invalidated`；已提交事实不可改写） | `revoked_action_scopes: dispatch:<dispatchId>`；容器换代递增 `container_generation` | Reconciler / 取消入口 `tx(client)` | `turn_dispatches` → `revoked_action_scopes` | 取消先于提交必拒零写；提交先于取消保留已提交事实 | PR-2b |

---

## 3. D-C3：新提案迁 PG 唯一权威、首次响应丢失、未知收敛与事务锁序

### 3.1 唯一执行权威拍板：新提案整体迁入 PG，旧 SQLite 仅排空

现网 [runtime.ts](../packages/commercial/src/system-assistant/runtime.ts#L43-L60) 将提案与执行状态机置于 Master 进程私有 `ledger.sqlite`（[storage/src/systemActions.ts](../packages/storage/src/systemActions.ts#L162-L176)），而 [pgReceipts.ts](../packages/commercial/src/system-assistant/pgReceipts.ts#L68) 仅按随机 `actionId` 加 `pg_advisory_xact_lock`，导致蓝绿切流 404、双实例同业务键生成不同 `actionId` 绕过去重，且 [systemActionPgReceipts.integ.test.ts](../packages/commercial/src/__tests__/systemActionPgReceipts.integ.test.ts#L100-L115) 复用同一 claim 无法证明跨实例互斥。

**正式拍板：P0 将新提案整体迁入 PG 唯一权威表 `system_action_proposals`（不采用 SQLite+PG 混合双写路由方案）**：

1. **PG `system_action_proposals` 唯一权威表职责**：
   - 承载提案全生命周期状态、不可变受理快照（10 字段）、非敏感 scope/版本摘要（终态仍保留，不受 `sealed` 清理影响）、`request_binding_hash`、`frozen_input_hash`、`preview_hash`、`expected_version`、`challenge` 一次性证据、`claim` 归属与 `owner_id / lease_epoch / executor_identity` 栅栏；
   - **密封参数加密与成套恢复**：敏感 `sealed_payload` 采用 PG 外置 KMS/主密钥环（支持 `key_id` 轮换，替代单机 [privateState.ts](../packages/commercial/src/system-assistant/privateState.ts#L41-L62) 本地 `key.bin`），密钥环与 PG 备份成套恢复；缺密钥/密钥损坏时服务启动或解密 **fail-closed 拒绝启动/执行**，绝不静默生成新密钥覆盖；
   - **跨实例业务键唯一约束**：`UNIQUE (user_id, idempotency_key)` 落于 PG 表级索引，彻底消除多实例并发同业务键生成两个 `actionId` 的竞态；
   - **同连接审计与 PG 正回执**：业务提交、业务审计日志与 `system_action_receipts`（扩展兼容列，保留 `REVOKE UPDATE/DELETE` 只增语义，见 [0340_commercial_sync_compat.sql](../packages/commercial/src/db/migrations/0340_commercial_sync_compat.sql#L14-L31)）在**同一 PG 连接同一事务**内原子提交。
2. **旧 `ledger.sqlite` 退场策略（双读单写、绝不两边同时可批）**：
   - 切流后，所有新 `prepare`/`apply` **只写 PG `system_action_proposals`**；
   - 旧 `ledger.sqlite` 仅在过渡期提供**存量旧单只读查证 / 撤销 / 既定 `unknown` 核销排空**，**严禁在 PG 与 SQLite 两边同时允许新审批**；
   - 存量旧单若缺失受理快照证明：`prepared` 态禁止直接确认（提示重新发起），已终态仅返安全摘要，`unknown` 保留绑定与资源栅栏直至核销或人工结案；待旧单全部过 TTL 或收敛后下线 `ledger.sqlite` 读路径。

### 3.2 两种摘要严格分离

纠正现网 [service.ts](../packages/commercial/src/system-assistant/service.ts#L61-L88) 冻结前查重不区分 `prepare`/`apply` 的缺陷，强制分离两个摘要：

1. **原始请求绑定摘要（`request_binding_hash`，冻结前计算）**：
   - 覆盖 `{ sourceScope, sessionId, agentId, commandKind ('prepare'|'apply'), operationId, operationVersion, tenantOrgId, canonicalRawArgs }`；
   - 同一 `(user_id, idempotency_key)` 再次到达时：先完整验权（不得泄露他人或无权状态），再比对 `request_binding_hash`；**租户不同、意图不同或规范化入参不同一律返回 `CONFLICT`**（严禁把 `orgId` 塞进唯一键来允许同键第二次执行）。
2. **首次冻结派生摘要（`frozen_input_hash`，首次冻结后固定）**：
   - 首次冻结时一次性生成派生 UUID、冻结对象集合、资源版本、报价与权限上限并写入 `frozen_input_hash`；
   - 重放请求**严禁重算随机 ID 或重新归一化**；**跨轮次重试同一幂等键只能查证原单状态，绝不可借新轮次的授权重新执行**。

### 3.3 首次响应丢失闭环（修复 CLI 无法按业务键查单）

核实现网断流窗口：[oc-system.py](../packages/commercial/agent-sandbox/platform-runtime/bin/oc-system.py#L73-L82)、[L106-L141](../packages/commercial/agent-sandbox/platform-runtime/bin/oc-system.py#L106-L141) 将 `--request-id` 作为 `idempotencyKey`，但 `result` 仅接受 UUID（`proposalId`），且在 [systemHelpRelay.ts](../packages/gateway/src/systemHelpRelay.ts#L127-L134)、[L162-L165](../packages/gateway/src/systemHelpRelay.ts#L162-L165) 与 [internalHttp.ts](../packages/commercial/src/system-assistant/internalHttp.ts#L21-L23) 发生提交后断流时，调用方拿不到 UUID，旧 CLI 甚至误报“未执行”。

**冻结闭环方案**：
1. **新增最小只读查证端点/命令**：
   - Master 内部接口与 Relay 新增 `kind: 'lookup-by-key'`，按 **`(userId, sessionId, idempotencyKey)`**（`userId`/`sessionId` 强制取自可信 grant，不接受入参伪造）在 PG `system_action_proposals` 精确查单；
   - CLI 新增 `oc-system result --request-id <key>`（保留 `oc-system result <proposalId>` 兼容）。
2. **反探测与三态语义区分**：
   - 仅返回最小状态摘要 `{ found, proposalId?, state, safeCode, updatedAt }`，对他人键或跨会话键统一返回 `NOT_FOUND`（与不存在不可区分，不泄露他人键是否存在）；
   - 明确区分三类结果：① **纯读超时**（无副作用可安全重试读）；② **无业务效果的已知拒绝**（`failed` + 明确前置拒绝码）；③ **提交不明**（`unknown` / `RECONCILIATION_REQUIRED` / 断流查无回执——**查不到 ≠ 未执行**，禁止宣称未执行或引导盲重试）。
3. **未升级旧 CLI 限制**：旧 CLI 文案不能被新 Master 强制改写；在协议握手发现为未升级旧 CLI（不具备 V2 查证能力）时，**限制其发起本期新增写操作**，仅允许既有安全只读与受控兼容路径。

### 3.4 无正回执（`unknown`）收敛策略

纠正 v2 §2.4 “历史 `unknown` 均可自动收敛”的过强断言（实证：[service.ts](../packages/commercial/src/system-assistant/service.ts#L109-L122)、[storage/src/systemActions.ts](../packages/storage/src/systemActions.ts#L396-L434)、[systemActionPgReceipts.integ.test.ts](../packages/commercial/src/__tests__/systemActionPgReceipts.integ.test.ts#L91-L99)）：

| 查证证据组合 | 唯一允许的状态转移 | 硬禁止项 |
|---|---|---|
| **存在匹配绑定的 PG 正回执**（`system_action_receipts` 核对 `action_id + request_binding_hash + frozen_input_hash`） | 精确核销为 `succeeded`（即使事后用户已被撤权，仍保留已提交事实并限制敏感字段披露） | 严禁把已提交事实改判为 `failed` |
| **无 PG 正回执 ∧ 可证旧执行者已停机（[executorIdentity.ts](../packages/commercial/src/system-assistant/executorIdentity.ts#L40) `observe === 'gone'`）∧ 可证原事务未提交 ∧ `owner_id/lease_epoch` 已永久隔离** | 允许经受信恢复通道受控关闭为 `failed`（`safeCode: 'EXECUTOR_CRASHED_UNCOMMITTED'`），并强制写恢复审计记录、释放资源栅栏 | 严禁在旧执行者仍存活或 `observe === 'unknown'` 时关闭 |
| **其余一切情况（含无正回执且无法证死/证未提交）** | **保持 `unknown` 悬置与资源栅栏**，触发 P1 级告警进入人工核销队列（SLA：Dogfood ≤24h，Prod ≤2h，具名 On-call 负责人） | **严禁靠余额前后相等、业务表猜测或超时自动判失败** |

- **读写分离**：查询 `unknown` 摘要的只读端点与触发状态核销的 `reconcile` 写端点**严格分离**，`reconcile` 绝不可冒充 L0 纯读。

### 3.5 完整 PG 事务锁序、配额串行与迁移合规

针对现网 [pgReceipts.ts](../packages/commercial/src/system-assistant/pgReceipts.ts#L68-L78)（仅锁 `actionId` + `users FOR SHARE`）、[adminOperations.ts](../packages/commercial/src/system-assistant/adminOperations.ts#L481-L497)（再锁目标用户）与 [remoteMcpOperations.ts](../packages/commercial/src/system-assistant/remoteMcpOperations.ts#L201-L214)（`COUNT(*)` 后 `INSERT` 无总额串行锁）的并发隐患，冻结全仓统一 **8 段事务锁序**（所有写服务与撤权写点共同遵守，待更新行直接取 `FOR UPDATE` 避免锁升级死锁；**严禁在 `withPgActionReceipt` 事务回调内再次 `pool.connect()` 或发起任何网络/容器/文件 I/O**）：

```text
1. idempotency_key 占位 / 提案行锁（system_action_proposals: UNIQUE(user_id, idempotency_key)）
2. authz_revocation_epochs & users（涉及多用户时按 user_id::bigint 升序加锁，复用 refreshFamilyLock 约定）
3. orgs（涉及多组织时按 org_id::bigint 升序加锁）
4. org_memberships（按 (org_id, user_id) 升序加锁）
5. client_sessions / turn_dispatches（在线 apply 必核未终止且未 fence）
6. 业务配额串行锁（如 remoteMcp 按 user_id 取同域 advisory/父行锁，防 COUNT+INSERT 竞态；HTTP 与 Agent 共守同一锁键）
7. 目标业务资源行（FOR UPDATE + 版本 CAS / 业务唯一键，断言影响行数）
8. 同连接业务审计写入 + PG 正回执写入（system_action_receipts）
```

- **迁移与 DDL 门禁合规**：
  - 迁移文件遵循 14 位 UTC 时间戳命名（严格大于当前最新 `20261212003000_gpt63_astra_onboard_retire_62_astra.sql`）与 [migrationOrder.ts](../packages/commercial/src/db/migrationOrder.ts#L12-L34) / [migrate.ts](../packages/commercial/src/db/migrate.ts#L29-L58) 规则；
  - 并发建索引遵守 [check-pg-migration-safety.ts](../scripts/check-pg-migration-safety.ts#L139-L146) 非事务顶层与可重入要求；
  - 存量表扩列采用可空或带 `DEFAULT`，全部 DDL 须过 `npm run check:pg-migration-safety` 与 `npm run check:ddl-audit:premerge`（核实 [check-ddl-audit-premerge.ts](../scripts/check-ddl-audit-premerge.ts#L115-L122)、[L723-L767](../scripts/check-ddl-audit-premerge.ts#L723-L767) 及 [oc-governor.sh](../scripts/harness-gate/oc-governor.sh#L1396-L1410)、[L1546-L1558](../scripts/harness-gate/oc-governor.sh#L1546-L1558)：并非新增表必免审、也并非所有 DO 块必转人工；命中需审批项须走人工内容绑定凭证，严禁 Agent 代批）。

---

## 4. D-C4：禁止效果白名单、P0 3+1 具名卡片与存量操作逐项裁决

### 4.1 禁止效果硬边界（L2 是风险等级，不是开放许可）

**统一四步决策链**：`是否本期开放 → 允许入口/来源 → 字段与风险下限 → 是否有合格确认`。**L3 永久不得降级为 `high`；无明确证明一律拒写或转合格确认。**

1. **P0 新代办路径全档 fail-closed 拒绝清单**（不论 L1/L2，任何新代办入口一律阻断，断言业务与外部效果数为 `0`）：
   - **对外消息发送**：含 [adminAlerts.ts](../packages/commercial/src/http/adminAlerts.ts#L619-L665) 的 `alerts.channel.test`（全风险档均禁，且 `test` 与 `rebind` 拆分为独立动作与独立策略）；
   - **容器业务写**：任何经容器代理或容器内副作用写路径（留 P2-B Outbox/Inbox）；
   - **支付与提现**：含 [sitePayRoutes.ts](../packages/commercial/src/http/sitePayRoutes.ts#L582-L615) 提现与资金流转写（留 P2-C 独立不可变收款方 + 整数分 `amountFen` + 二人复核契约）；
   - **自治治理代审批**：[router.ts](../packages/commercial/src/http/router.ts#L611-L618) + [admin/governance.ts](../packages/commercial/src/http/admin/governance.ts#L58-L66)（仅限已验 UID 3 + 服务可用，复用 [GovernanceApprovalBlock.tsx](../packages/web-react/src/components/iui/GovernanceApprovalBlock.tsx#L217-L296)，严禁 Agent 自动决策或代批）。
2. **`admin.users.adjust-credits` 单列决策**：
   - 核实 [adminOperations.ts](../packages/commercial/src/system-assistant/adminOperations.ts#L446-L497) 与 [adminSystemOperations.test.ts](../packages/commercial/src/__tests__/adminSystemOperations.test.ts#L581-L593) 已存在单笔积分调整高危确认流；
   - **拍板**：**不纳入 P0 新代办直通或任何资金域扩域**；保留其既有显式人工高危确认路径（并同步纳入公共策略门、撤权 epoch 校验、同连接审计与锁序，由专项评审单列签字）；**绝不误停既有人工 HTTP 审批，也严禁借 V1 协议或别名绕过本期禁区获得新效果**。

### 4.2 P0 3+1 具名验收卡片（唯一首切片）

保留 [assemble.ts](../packages/commercial/src/system-assistant/assemble.ts#L45-L60) 的工厂边界，不强拆其余操作；仅对以下 **3 项代表性已有写操作 + 1 项安全新 L0 纯读**完成新 `CapabilitySpec` 首切片交付（三个工厂合计 9 个 ID，**本期仅切以下 3 个具名写 ID**）：

| 卡片 | 具名操作 ID | 源码锚点 | 冻结契约与验收硬条件 |
|---|---|---|---|
| **试迁 #1（动态归一化类）** | `preferences.update` | [preferenceOperations.ts](../packages/commercial/src/system-assistant/preferenceOperations.ts#L109-L138) | 1. 拆离 `publicInputSchema` 与 `frozenArgsSchema`（执行期严禁重跑 `resolvePreferencesPatch` 归一化）；<br>2. **仅单字段 `theme` 可作为 L1 候选**，且必须在同 PR 证明：旧值版本 CAS + 单次/窗口限流 + 跨调用累计上限（防拆分绕过）；**未同时证明前暂全量归 L2**（若 L1 为空集，同步调整直通成功门）；<br>3. 任何多字段更新或含 `theme` 之外字段（含 privacy 等）**必为 L2**。 |
| **试迁 #2（聚合冻结类）** | `notifications.read-all` | [notificationOperations.ts](../packages/commercial/src/system-assistant/notificationOperations.ts#L33-L58) | 1. 落地新管线 `parse → authorizeSubject → loadSnapshot → evaluateRiskTier(snapshot) → freeze`（解决现网 [service.ts](../packages/commercial/src/system-assistant/service.ts#L74) 在 snapshot 前定级的断层）；<br>2. 先快照冻结目标 `messages[]` 与摘要；**零项（`count === 0`）显式定义为只读 no-op 或 `CONFLICT` 拒绝**（不制造空提交回执）；<br>3. **`count > 1` 必为 L2**；在未证明可逆撤销语义前，单条（`count === 1`）亦暂保持 **L2**。 |
| **试迁 #3（派生字段类）** | `mcp.remote.create` | [remoteMcpOperations.ts](../packages/commercial/src/system-assistant/remoteMcpOperations.ts#L28-L43)、[L160-L220](../packages/commercial/src/system-assistant/remoteMcpOperations.ts#L160-L220) | 1. 首次冻结派生 `serverId`（UUID），以 `UNIQUE(user_id, idempotency_key)` + 业务键幂等防重放重算；<br>2. 补齐**同用户配额串行锁**（修复 L203–214 `COUNT(*)` + `INSERT` 并发超额竞态，HTTP 与 Agent 共守同一锁）；<br>3. 首切片强制显式 `enabled: false`、`auth_type: 'none'`（零凭据）、**零外部探测网络请求**、拒绝歧义/内网/含凭据 URL；确认预览与回执**不得原样复述非可信原址**。 |
| **唯一新 L0 纯读** | `org.self.permissions`（planned 新 ID） | 对照 [accountAndDevApiOperations.ts](../packages/commercial/src/system-assistant/accountAndDevApiOperations.ts#L73-L113)、[membersRoutes.ts](../packages/commercial/src/http/org/membersRoutes.ts#L119-L133)、[governanceRoutes.ts](../packages/commercial/src/http/org/governanceRoutes.ts#L79-L97) | 1. 空入参 `{}`，仅查询调用方本人当前活跃组织，零自由文本、无分页；<br>2. PG **`BEGIN READ ONLY`** 单快照查询（`LIMIT 2`），零 `ensure`/零外部访问；<br>3. 白名单 DTO 仅返回 `{ orgRole, canManageBilling, billingEnabled }`（总序列化 **≤ 512 UTF-8 字节**）；**严禁返回 `orgId`、组织名称、余额或成员列表**；<br>4. 无活跃组织 → fail-closed 拒绝；多条活跃组织 → fail-closed 拒绝 + 触发告警。 |

### 4.3 全部 13 项存量静态 `low` 操作逐项裁决（纠偏 v2 三处错误 ID）

> **ID 纠偏**：v2 §4.2 中出现的 `notification.read-all`、`plugin.toggle`、`session.model` 均非注册表真实 ID，**严禁作为策略键使用**；以下为 `wt-p0-pr0-baseline` 源码实核的完整 **13 项静态 `low`** 清单：

| # | 真实注册 ID | 源码锚点 | P0 裁决与约束 | 同步需更新的单测与 References 文档 |
|---|---|---|---|---|
| 1 | `preferences.update` | [preferenceOperations.ts](../packages/commercial/src/system-assistant/preferenceOperations.ts#L109-L138) | **试迁卡片 #1**：仅单字段 `theme` 在证完 CAS/限额/累计后可作 L1 候选，否则暂全 L2；多字段必 L2 | [preferences.md](../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/preferences.md) + 对应单测 |
| 2 | `notifications.mark-read` | [notificationOperations.ts](../packages/commercial/src/system-assistant/notificationOperations.ts#L33-L58) | 冻结单条对象；未证可撤销前先升 **L2** | [systemNotificationOperations.test.ts](../packages/commercial/src/__tests__/systemNotificationOperations.test.ts#L33-L68)、[sharing-notices.md](../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/sharing-notices.md#L16) |
| 3 | `notifications.read-all` *(纠偏 `notification.read-all`)* | [notificationOperations.ts](../packages/commercial/src/system-assistant/notificationOperations.ts#L33-L58) | **试迁卡片 #2**：零项定义 no-op/拒；`count > 1` 必 **L2**；未证可逆前单条先 **L2** | [systemNotificationOperations.test.ts](../packages/commercial/src/__tests__/systemNotificationOperations.test.ts#L45-L69)、[sharing-notices.md](../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/sharing-notices.md#L17)（删除 `apply` 直通示例） |
| 4 | `plugins.toggle` *(纠偏 `plugin.toggle`)* | [pluginOperations.ts](../packages/commercial/src/system-assistant/pluginOperations.ts#L108-L131) | 改变下轮工具集与权限边界，**升至 L2** | [systemNewOperations.test.ts](../packages/commercial/src/__tests__/systemNewOperations.test.ts#L236-L266)（改“直通拒→确认成功→重放不重”）；[plugins.md](../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/plugins.md#L17)（已用 `prepare`，核对一致） |
| 5 | `sessions.model.update` *(纠偏 `session.model`)* | [sessionWriteOperations.ts](../packages/commercial/src/system-assistant/sessionWriteOperations.ts#L214-L253) | 影响计费费率且无同/降费率比较器，**升至 L2**，事务内复核模型权限与成本 | [systemNewOperations.test.ts](../packages/commercial/src/__tests__/systemNewOperations.test.ts#L136-L139)（改直通拒→确认成功）；[models.md](../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/models.md#L16-L18)（已写 medium） |
| 6 | `admin.alerts.ack` | [adminOperations.ts](../packages/commercial/src/system-assistant/adminOperations.ts#L348-L376) | 改变团队跟进状态且需冻结事件代次/`last_transition_at`，**升至 L2** | [adminSystemOperations.test.ts](../packages/commercial/src/__tests__/adminSystemOperations.test.ts#L424) 及 [L494-L517](../packages/commercial/src/__tests__/adminSystemOperations.test.ts#L494-L517)；[admin-ops.md](../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/admin-ops.md#L35-L38)（删除 `apply` 直通示例） |
| 7 | `feedback.submit` | [feedbackOperations.ts](../packages/commercial/src/system-assistant/feedbackOperations.ts#L53-L87) | 写入管理团队可见队列，非本人单条可逆状态，**升至 L2** + 脱敏预览 | 对应单测与 references（核对改为 `prepare`） |
| 8 | `sessions.metadata.update` | [sessionMetadataOperations.ts](../packages/commercial/src/system-assistant/sessionMetadataOperations.ts#L24-L56) | 按字段影响复审；未证可逆与限额前统一 **升至 L2** | [sessions-goals.md](../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/sessions-goals.md) + 对应单测 |
| 9 | `sessions.archive.update` | [sessionWriteOperations.ts](../packages/commercial/src/system-assistant/sessionWriteOperations.ts#L99-L150) | 未证跨调用防拆分与完整撤回前 **升至 L2** | [sessions-goals.md](../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/sessions-goals.md) + 对应单测 |
| 10 | `sessions.project.move` | [sessionWriteOperations.ts](../packages/commercial/src/system-assistant/sessionWriteOperations.ts#L152-L212) | 变更归属项目边界与上下文权限关联，**升至 L2** | [sessions-goals.md](../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/sessions-goals.md) + 对应单测 |
| 11 | `projects.create` | [projectWriteOperations.ts](../packages/commercial/src/system-assistant/projectWriteOperations.ts#L130-L191) | 占配额且无自动回滚证明，不因静态 `low` 豁免，**升至 L2** | [projects-files.md](../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/projects-files.md) + 对应单测 |
| 12 | `projects.update` | [projectWriteOperations.ts](../packages/commercial/src/system-assistant/projectWriteOperations.ts#L193-L311) | 含项目指令/配置变更影响后续 Agent 行为，**升至 L2** | [projects-files.md](../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/projects-files.md) + 对应单测 |
| 13 | `projects.restore` | [projectWriteOperations.ts](../packages/commercial/src/system-assistant/projectWriteOperations.ts#L313-L389) | 恢复已删资产与联动关系，未证限额与幂等前 **升至 L2** | [projects-files.md](../packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant/references/projects-files.md) + 对应单测 |

> **单测改造红线**：上述受升档影响的单测一律升级为**「直通 `apply` 被拒且 DB 零写入 → 合规 `prepare+confirm` 一次成功 → 同键重放不重复执行」**，完整保留原幂等、归属与审计断言；**严禁靠删测或全局放宽期望取绿**。

### 4.4 全部 23 项存量写操作公共安全门处置表

重构 3 项试迁操作**绝不意味着其余 20 项存量写可绕过公共安全门**。全部 23 项写操作均强制接入公共策略引擎、撤权 epoch 核验、PG 提案唯一权威、域级熔断与同连接审计：

| 类别 / 数量 | 全部具名 ID（实核共 23 项） | 源码锚点 | P0 架构模式 | 公共安全门与特殊约束 |
|---|---|---|---|---|
| **P0 新 `CapabilitySpec` 试迁（3 项）** | `preferences.update`、`notifications.read-all`、`mcp.remote.create` | 见 §4.2 | 原生新 `CapabilitySpec` | 见 §4.2 具名验收卡片 |
| **存量静态 `low` 升档接管（11 项，不含已试迁 2 项）** | `notifications.mark-read`、`plugins.toggle`、`sessions.model.update`、`admin.alerts.ack`、`feedback.submit`、`sessions.metadata.update`、`sessions.archive.update`、`sessions.project.move`、`projects.create`、`projects.update`、`projects.restore` | 见 §4.3 | Legacy Adapter 包装接入 `policyEngine`（planned） | 全部强制 L2（经浏览器/原生确认），强制过撤权 epoch、PG 提案表、同连接审计与域级熔断；`admin.alerts.ack` 补冻结事件代次 |
| **存量 `medium` 接管（3 项，不含已试迁 `mcp.remote.create`）** | `mcp.remote.update`（[remoteMcpOperations.ts](../packages/commercial/src/system-assistant/remoteMcpOperations.ts#L223)）、`mcp.remote.toggle`（[L344](../packages/commercial/src/system-assistant/remoteMcpOperations.ts#L344)）、`admin.pools.reset-cooldown`（[adminOperations.ts](../packages/commercial/src/system-assistant/adminOperations.ts#L380)） | 同左 | Legacy Adapter 包装接入 `policyEngine`（planned） | 维持 L2，强制过撤权 epoch、PG 提案表、URL/配额校验、同连接审计与熔断 |
| **存量 `high` 常规接管（4 项）** | `sessions.delete`（[sessionWriteOperations.ts](../packages/commercial/src/system-assistant/sessionWriteOperations.ts#L265)）、`projects.delete`（[projectWriteOperations.ts](../packages/commercial/src/system-assistant/projectWriteOperations.ts#L391)）、`mcp.remote.delete`（[remoteMcpOperations.ts](../packages/commercial/src/system-assistant/remoteMcpOperations.ts#L397)）、`devapi.keys.revoke`（[accountAndDevApiOperations.ts](../packages/commercial/src/system-assistant/accountAndDevApiOperations.ts#L198)） | 同左 | Legacy Adapter 包装接入 `policyEngine`（planned） | 维持 L2-High，强制过撤权 epoch、PG 提案表、同连接审计与熔断；`devapi.keys.revoke` 严禁扩展为创建/展示明文 key（L3 红线） |
| **存量 `high` 特例限制（2 项）** | `admin.users.adjust-credits`（[adminOperations.ts](../packages/commercial/src/system-assistant/adminOperations.ts#L446)）、`admin.settings.update`（[adminOperations.ts](../packages/commercial/src/system-assistant/adminOperations.ts#L507)） | 同左 | Legacy Adapter + 专项隔离门 | ① `admin.users.adjust-credits` 按 §4.1 单列：不扩域/不直通，保留既有显式人工高危审批并加等价保护与同连接锁序；<br>② `admin.settings.update` **硬编码排除全部安全开关、熔断键与禁用域名单**（修复 [adminOperations.ts](../packages/commercial/src/system-assistant/adminOperations.ts#L133-L140)、[L507-L512](../packages/commercial/src/system-assistant/adminOperations.ts#L507-L512)，严禁 Agent 关闭约束自身的安全门）。 |

*(计核：试迁 3 项 + 其余静态 low 11 项 + 其余 medium 3 项 + 常规 high 4 项 + 特例 high 2 项 = **23 项写操作完整闭合**。)*

### 4.5 29 项存量纯读 L0 验证与非可信文本防线

- **L0 零副作用统一验证口径**：所有基于 PG 的读操作必须在同连接 `BEGIN READ ONLY` 事务中执行（注意外围 `BEGIN` 不会自动约束内部另取连接的读源，须断言零额外 `pool.connect()`）；非 PG 读源（如 [stateReadOperations.ts](../packages/commercial/src/system-assistant/stateReadOperations.ts#L80-L84) 运行态观测）使用端口替身并断言零写/零 `ensureContainerReady` 调用；未取证不得标 `L0`。
- **可选正文/非可信文本逐字段定界**：对 [readOperations.ts](../packages/commercial/src/system-assistant/readOperations.ts#L34-L39)、[stateReadOperations.ts](../packages/commercial/src/system-assistant/stateReadOperations.ts#L52-L65) 与 [remoteMcpOperations.ts](../packages/commercial/src/system-assistant/remoteMcpOperations.ts#L130-L153) 的可选正文、指令、URL、工具描述与探测错误设定显式白名单字段与字节上限。
- **反注入强制点**：不依赖关键词测试证明“非可信文本不能驱动写”——写授权**只能来自外部可信门或本人显式确认**；无独立可验证意图上限的直通路径直接关闭。

---

## 5. 两项范围瘦身拍板（S1、S2）

### 5.1 S1：移出 v2 §5.3 的 UI 3 字段 5 包运行旁路

- **现状核实**：`inbound.message` 构造、重试、恢复与队列横跨 5 个包（[protocol/frames.ts](../packages/protocol/src/frames.ts#L138-L144)、`packages/client-core` 至少 5 处发包/恢复点如 [outboundSendAndRetry.ts](../packages/client-core/src/chat/socketCore/outboundSendAndRetry.ts#L211-L236)、[masterTurnAdmission.ts](../packages/commercial/src/ws/bridge/masterTurnAdmission.ts#L694-L712)、[turnDispatchInbox.ts](../packages/gateway/src/turnDispatchInbox.ts#L289-L297)、[useComposerSend.ts](../packages/web-react/src/hooks/useComposerSend.ts#L520-L547)），且 P0 仅交付 3+1 操作，无任何消费者使用 `{ surfaceEnum, tabEnum, safeErrorCode }`。
- **冻结裁决**：
  1. **P0 不采集、不传输、不消费** UI 3 字段旁路，不在 P0 改动上述 5 包运行时链路；
  2. P0 仅保留严格协议样例与反例单测，验证**「未注册 → 无传输、无渲染、无网络」**，以及拒绝伪造/嵌套/流式 `platform_handoff` 块（明确 [ReadOnlySystemActionsBoundary.tsx](../packages/web-react/src/components/iui/ReadOnlySystemActionsBoundary.tsx#L5-L8) 仅移除 `systemActions`，不可由此推导新卡安全）；
  3. opt-in 5 包接线、服务端偏好权威、显式附件、双次验真 `platform_handoff` 前端体系、`AdminCopilotDrawer` 预填扩充与跨 Tab/跨设备回执总线**统一延后至 P1**（退出门 #6 相应拆分为「P0 未注册隔离反例」与「P1 启用态正反例」）。

### 5.2 S2：P0 不建空壳 `ContainerProxyAdapter` 纯读接口

- **现状核实**：P0 全部 3+1 操作均运行于 Master PG 侧，无容器侧调用方；且 [containerApiProxy.ts](../packages/commercial/src/http/containerApiProxy.ts#L452-L458) 本身不调用 `ensureContainerReady`（拉起分支位于 [preRouteDispatch.ts](../packages/commercial/src/http/routes/preRouteDispatch.ts#L455-L457)），既有运行态只读观测（[stateReadOperations.ts](../packages/commercial/src/system-assistant/stateReadOperations.ts#L80-L84)、[runtimeStatusRead.ts](../packages/commercial/src/system-assistant/runtimeStatusRead.ts#L1-L11)）已天然不拉起容器。
- **冻结裁决**：
  1. **P0 不开发 `ContainerProxyAdapter` 空壳接口**；
  2. 以红线测试书面并机械锁定：**严禁任何 `oc-system` 路径接入容器业务写；现有容器观察态严禁拉起 `ensureContainerReady`**；
  3. 真正容器异步写 Outbox/Inbox 整体留 **P2-B**（并预先修正 v2 §3.2 的 Inbox 唯一键设计：P2-B Inbox 必须按 `(scope, actionId)` 唯一、另行比对 `inputHash` 以拒绝同 ID 异参，绝不将 `(actionId, inputHash)` 设为联合唯一键）。

---

## 6. W1–W5 实施前冻结契约

### 6.1 W1：双状态机、历史授权与 3 路救援通道

1. **零破坏线协议状态映射**：
   - 核实 [protocol/src/systemActions.ts](../packages/protocol/src/systemActions.ts#L2-L9)、[storage/src/systemActions.ts](../packages/storage/src/systemActions.ts#L165-L173) 与 [systemActionsApi.ts](../packages/web-react/src/lib/api/systemActionsApi.ts#L12-L22) 当前无 `Challenged`/`Invalidated` 状态枚举；
   - **冻结**：挑战沿用 `prepared` 态一次性证据（重新挑战立即作废旧挑战 nonce）；所有逻辑失效（降权、封禁、换组织、重入、取消、重授敏感权、epoch 不匹配）统一映射现有终态 **`failed` + 稳定安全码**（`AUTHORIZATION_REVOKED` / `SCOPE_INVALIDATED` / `EPOCH_MISMATCH`），TTL 超时仍为 `expired`，本人主动拒绝仍为 `denied`。
2. **完整转移与并发不变量**：
   - 状态机 A（在线活跃轮次）补全 `read` 正常返回、`prepare` 向状态机 B 的持久交接与 `unknown` 核销路径；
   - 状态机 B（PG 持久提案）补全 `prepared(challenged)` 后的拒绝/二次挑战/并发失效与执行后失权路径；
   - **提交与撤权线性化规则**：提交先于撤权 → 保留 `succeeded` 事实、限制敏感详情披露；撤权先于提交 → 事务内重核必拒、零新效果；**绝不改已提交事实为失败**。
3. **3 路权限与救援通道严格分离**（解决 [operations.ts](../packages/commercial/src/system-assistant/operations.ts#L59-L69) 双分支修复后与救援互锁问题）：
   - **通道 1（正常 `detail` / `replay` / `challenge` / `confirm`）**：走完整异步授权管线（当前实时 ACL ∩ 受理冻结上限 ∩ 已注册检查）；未知 ID 与已下架 ID 一律 fail-closed 拒绝，**零敏感预览与参数返回**；
   - **通道 2（本人最小查证 `lookup-by-key` / 安全状态摘要 & `deny`）**：独立验证主体归属、来源与安全码，不读取敏感预览；即便操作已下架或安全开关关闭，本人仍可查安全状态与主动 `deny`；
   - **通道 3（受信恢复 `reconcile`）**：按绑定键核对 PG 正回执或受控关闭，**不授予任何敏感读取权**。
4. **修复 Native `browserHttp.ts` 前置依赖 & 终态非敏感摘要持久化**：
   - 核实 [browserHttp.ts](../packages/commercial/src/system-assistant/browserHttp.ts#L76-L81)、[L99-L105](../packages/commercial/src/system-assistant/browserHttp.ts#L99-L105) 的 Native reauth/write 链路先调 `service.detail().previewHash`，操作下架后会被阻断在 `reconcile` 之前；PR-3 改为对 `deny`/`reconcile` 独立构造受控绑定证明（完整保留设备签名与证书存活校验，绝不跳过设备认证）；
   - 核实 [storage/src/systemActions.ts](../packages/storage/src/systemActions.ts#L216-L222)、[L431-L434](../packages/storage/src/systemActions.ts#L431-L434) 终态清空 `sealed`；新 PG `system_action_proposals` 独立持久化非敏感 `scope_summary / operation_version / actor_role_cap / org_scope_cap`，确保终态历史授权可判定且不保留敏感入参；
   - **跨会话隔离**：[internalHttp.ts](../packages/commercial/src/system-assistant/internalHttp.ts#L56) 的 `result` 与 `lookup-by-key` 强制校验 `sessionId` 一致，**P0 不授予跨会话历史查询权**。

### 6.2 W2：读写分离 `CapabilitySpec`、同步→异步清册与 V1/V2 协商 8 组合

1. **按 `effect` 判别联合的 `CapabilitySpec`**：
   - 修正 [operations.ts](../packages/commercial/src/system-assistant/operations.ts#L6-L39)、[L52-L55](../packages/commercial/src/system-assistant/operations.ts#L52-L55) 读写共用形状缺陷：拆为 `ReadCapabilitySpec`（仅 `publicInputSchema` + `readOutputSchema` + `policyId` + `read`，**禁填假执行器钩子**）与 `WriteCapabilitySpec`（强制 `operationVersion`、`policyId`、`publicInputSchema`、`frozenArgsSchema`、`receiptSchema`、`maxRiskTier`、`concurrencyPolicy`、`auditSpec`、`loadSnapshot`、`evaluateRiskTier`、`authorizeExecution`、`execute`）；
   - 执行序固定为：`parse → authorizeSubject → loadSnapshot → evaluateRiskTier(snapshot) → freeze`；提交前风险升高返 `CONFLICT` 要求重新提案；旧提案 `operationVersion` 不匹配必须重新提案，严禁静默改写冻结数据。
2. **同步 → 异步全路径读回消费点清册（PR-3 必须同批切换，禁止漏 `await` 断言 Promise）**：
   - [browserHttp.ts](../packages/commercial/src/system-assistant/browserHttp.ts#L56-L59)、[L78](../packages/commercial/src/system-assistant/browserHttp.ts#L78)、[L102](../packages/commercial/src/system-assistant/browserHttp.ts#L102)、[L116-L135](../packages/commercial/src/system-assistant/browserHttp.ts#L116-L135)
   - [internalHttp.ts](../packages/commercial/src/system-assistant/internalHttp.ts#L56)
   - [systemOperationService.test.ts](../packages/commercial/src/__tests__/systemOperationService.test.ts#L37-L38)、[L61](../packages/commercial/src/__tests__/systemOperationService.test.ts#L61)
   - [systemHelpHttp.test.ts](../packages/commercial/src/__tests__/systemHelpHttp.test.ts#L83)、[L96](../packages/commercial/src/__tests__/systemHelpHttp.test.ts#L96)
   - [systemActionPgReceipts.integ.test.ts](../packages/commercial/src/__tests__/systemActionPgReceipts.integ.test.ts#L103)
3. **CLI ↔ Relay ↔ Master V1/V2 协商 8 组合与双层错误解析**：
   - 核实 [systemHelpRelay.ts](../packages/gateway/src/systemHelpRelay.ts#L12-L19) 与 [internalHttp.ts](../packages/commercial/src/system-assistant/internalHttp.ts#L17-L24) 两处 `.strict()` 校验及 [protocol/src/systemHelp.ts](../packages/protocol/src/systemHelp.ts#L2) `system-help-relay-v1`；
   - **上线顺序**：严格遵循 **Master → Relay → CLI**；CLI↔Relay 与 Relay↔Master 独立定义能力交集，**先执行只读能力握手**；无 V2 支持时仅走安全 V1 子集，**严禁发出写请求后再降级重发**；
   - **8 组合兼容性矩阵**（必测）：`(旧/新 CLI) × (旧/新 Relay) × (旧/新 Master)` + 旧授权票缺上限 + 旧 Web/Native 客户端读取新提案；
   - **V2 游标完整性**：`catalog` 游标绑定 `{ subjectId, userAuthzEpoch, filterHash, catalogVersion }` 并做 HMAC 完整性校验；对不可见 ID 严禁泄露存在性差异；
   - **双层错误透传与解析**：修复 [systemHelpRelay.ts](../packages/gateway/src/systemHelpRelay.ts#L164) 丢弃非 2xx 体、[systemHelpHttp.ts](../packages/gateway/src/systemHelpHttp.ts#L37-L39) 压平为 503、[oc-system.py](../packages/commercial/agent-sandbox/platform-runtime/bin/oc-system.py#L132-L141) 未解析 HTTP 200 内 `action.state === 'failed' | 'unknown'` 的缺陷；受控错误码模板渲染，严禁返回可执行命令字符串/SQL/堆栈/内部 URL。

### 6.3 W3：首切片具名化与容器非交付边界

已完整固化于 **§4.2（3+1 具名验收卡片）** 与 **§5.2（S2 不建 `ContainerProxyAdapter` 空壳）**，此处不重复展开。

### 6.4 W4：回执 ≤8 KiB UTF-8 预算、统一确定回执与单标签刷新口径

1. **PG 提交前生成统一确定回执（消除正常/对账形状分叉）**：
   - 修复 [service.ts](../packages/commercial/src/system-assistant/service.ts#L158-L160)（正常执行事后补 `extractReceiptChanges`，而 PG 内 `withPgActionReceipt` 未含 `changes`，导致 `reconcile` 恢复后形状不一致）及 [L32-L34](../packages/commercial/src/system-assistant/service.ts#L32-L34) `before/after` 错填 bug，同时对齐 [systemActionsApi.ts](../packages/web-react/src/lib/api/systemActionsApi.ts#L99-L112)（允许空数组）与 [pgReceipts.ts](../packages/commercial/src/system-assistant/pgReceipts.ts#L22)（`min(1)`）的边界不一致；
   - **规则**：P0 不扩线协议新字段；所有新写操作在 PG 提交前一次性生成最终确定 `SystemActionResult` 并写入 `system_action_receipts.result_json`，确保正常完成与故障 `reconcile` 结果逐字节同形。
2. **≤ 8 KiB UTF-8 字节预算与截断策略**：
   - 新写 `result_json` UTF-8 序列化严格 **≤ 8,192 字节**；
   - 超限时：**优先整块丢弃可选 `changes` 数组**，严禁截断任何 ID/安全码或非法切分多字节 UTF-8 字符；若去掉可选 `changes` 后必填项仍超 8 KiB，**在提交前直接拒绝**；历史存量超大单据读取走兼容投影，绝不误判 `unknown`。
3. **兼容读端先上线与回退下限**：
   - 先发布兼容读端（允许版本化扩展字段，避免 [pgReceipts.ts](../packages/commercial/src/system-assistant/pgReceipts.ts#L43-L44) 将新写端回执误判为 `PgActionOutcomeUnknown`）与统一验证器，再启新写端；
   - **回退下限铁律**：任何生产回退目标版本**必须包含兼容读端、撤权 epoch 写点与禁止无上限旧票审批守卫**；回退流程为「关新写开关 → 排空 in-flight → 保留查证/对账与 epoch 写点」。
4. **单标签确定刷新口径**：
   - 依据 [systemActionsApi.ts](../packages/web-react/src/lib/api/systemActionsApi.ts#L247-L265)、[L406-L511](../packages/web-react/src/lib/api/systemActionsApi.ts#L406-L511)，P0 刷新语义精确冻结为：**「已观察（客户端收到回执）、当前身份（`assertCurrent` 通过）且已完成（`state === 'succeeded'`）触发一次对应视图重取」**；
   - 必测反例：`accepted`/`unknown` 不触发完成刷新、重复回执幂等去重、切号后丢弃过期回执、故障恢复后补刷；CLI `apply` 无前端卡片时的跨 Tab/跨设备主动推送留 **P1+**。

### 6.5 W5：动作级清单与机械门禁

1. **零回归继承 + 新增清单与门禁文件**：
   - 原样保留 [admin-route-inventory.test.ts](../packages/commercial/src/__tests__/admin-route-inventory.test.ts#L44-L65)（实核 [router-admin-baseline.json](../packages/commercial/src/__tests__/router-admin-baseline.json) 共 **205 条记录**，其中 **81 条 `pathPrefix`**、去重 `pathValue` 为 **50 种**，勿混称“81 个不同前缀”）与 [containerRouteProxyClosure.test.ts](../packages/commercial/src/__tests__/containerRouteProxyClosure.test.ts#L108-L122)；
   - 已在 PR-0 落地 [action-parity-inventory.ts](../packages/commercial/scripts/action-parity-inventory.ts)、[action-parity-inventory.json](../arch/action-parity-inventory.json)、[action-parity-inventory.test.ts](../packages/commercial/src/__tests__/action-parity-inventory.test.ts) 与 [systemAssistantParityBaseline.test.ts](../packages/commercial/src/__tests__/systemAssistantParityBaseline.test.ts)（PR-0 锁定基线、棘轮校验与隔离反例红灯；PR-6 接通全链路增量阻断）。
2. **两套维度分离（不混淆“覆盖状态”与“业务可办状态”）**：
   - 稳定业务键 `actionKey`（区别于单次执行 UUID `actionId`）关联多入口（非 HTTP 入口不伪造 `method/path`）、`operationIds`、`authoritativePolicyId`、`businessHandler`、`owner`、`evidence`；
   - **清单覆盖状态（5 态）**：`full | partial | manual_l3 | exempt_internal | unresolved`；
   - **业务可办状态（6 态，按主体/来源/环境另列）**：`可读 | 可直写 | 需确认 | 手办 | 豁免 | 未验证`（废除操作数百分比放行）。
3. **P0 覆盖范围与豁免规则**：
   - 自动抽取全量 4 面基线（`wt-p0-pr0-baseline` 实核 **547** 条 = **364** 条 Commercial 路由[含动态子动作展开] + **40** 条 Org 路由 + **52** 项 `oc-system` 操作 + **91** 条 Gateway allowlist；覆盖态 `full: 85 / partial: 59 / manual_l3: 59 / exempt_internal: 12 / unresolved: 332`；关键域 **117** 条零 `unresolved`）；
   - **深度强收敛范围（禁止 `unresolved`）**：P0 3+1 具名卡片、全部 23 项存量写入口与读回、禁区（治理/外发 `adminAlerts.ts:619-625` `test`/`rebind`/资金 `sitePayRoutes.ts`/容器代理）及一切新增路由/操作；
   - 未触达存量非关键前缀允许在基线显式登记 `unresolved`（带 `owner + targetMilestone`），但 **CI 强制阻断任何新增 `unresolved`**；`exempt_internal` 必须登记 `owner + reason + expiresAt`（过期红灯，禁整段前缀笼统豁免）。
4. **双保险反例门禁**：
   - **谓词移除反例证明**：在隔离 fixture 中故意移除一条必需主体谓词（如 UID 3 或 `billingDelegate` 校验），断言观察到越权差分且门禁非零退出，恢复后转绿；
   - **独立期望拒绝表**：不因“HTTP 与 Agent 二者相等”即判通过（防止共用错误谓词时两端同时放宽）；对每条策略规则维护独立的期望拒绝矩阵表逐因子校验。

---

## 7. 6-PR 执行矩阵、8 条硬退出门槛与独立放行边界

### 7.1 6-PR 依赖切片表（不含无依据周数承诺）

| PR 切片 | 依赖前置 | 明确交付范围 | 出口检查与回退边界 |
|---|---|---|---|
| **PR-0（本 PR，立即）** | 无 | 固化本 v2.1 冻结规格书；52 项存量契约/行为快照（[systemAssistantParityBaseline.test.ts](../packages/commercial/src/__tests__/systemAssistantParityBaseline.test.ts)）；[action-parity-inventory.json](../arch/action-parity-inventory.json)（547 条基线）与 [action-parity-inventory.test.ts](../packages/commercial/src/__tests__/action-parity-inventory.test.ts) 门禁与反例框架；S1/S2 红线只读断言 | 零新能力开放、零线上行为变化；`npm run check:docs-links` 与基线单测全绿 |
| **PR-1（PR #1622 已合，PR-0 后立即衔接）** | PR-0 | 仅补 **D-C1** 差额：不可变 `attempt` 绑定、`inFlight` 先于 `byCallKey`/`cwd` 注册、审批返回再验、B3 续租禁领新权+排队/销毁/计数、B4 显式端口冲突拒绝与重绑失效、B5 正向 env 白名单+profile 哨兵、B6 三类跨 B 轮独立延迟屏障 | **退出门 #1（含 B4/B5）全绿**；失败即关闭未证路径，绝不恢复跨轮共享文件 |
| **PR-2a / 2b** | PR-1 | **PR-2a**：新增 PG 迁移（`authz_revocation_epochs`、`revoked_action_scopes`、`system_action_proposals`、`system_action_receipts` 兼容列，时间戳 `> 20261212003000`）+ 兼容读端 + 密钥环加载器（过 `check:pg-migration-safety` & `check:ddl-audit:premerge`）；<br>**PR-2b**：接入 §2.4 全部 18 行撤权写点、10 字段不可变受理快照、`grant` 命令拆离、`helpActor.ts:18` `cs.agent_id` 校验与 `requireOrgRole` `LIMIT 2` | 观察态上线不启新写；通过全部 ABA 证明测试、滚动升级与旧票无上限禁写校验 |
| **PR-3** | PR-2b | 落地 `packages/commercial/src/auth/policyEngine.ts`（planned）；修复 [operations.ts](../packages/commercial/src/system-assistant/operations.ts#L59-L69) 双分支；3 路权限/救援通道分离；全路径读回同步→异步切换（含修 Native [browserHttp.ts](../packages/commercial/src/system-assistant/browserHttp.ts#L76-L105) 去 `detail.previewHash` 依赖）；新增 `lookup-by-key` / `result --request-id`；CLI↔Relay↔Master V1/V2 只读协商与双层错误透传 | 下架旧 `unknown` 可安全核销且 Native 不受阻；V1/V2 8 组合全绿；**绝不孤立先上线两行拒绝** |
| **PR-4** | PR-3 | 新提案切换 PG `system_action_proposals` 唯一写权威（旧 `ledger.sqlite` 切双读单写排空）；落实 §3.5 8 段事务锁序、同连接业务审计 + 提交前确定回执（≤8 KiB UTF-8）、§3.4 无正回执收敛策略、独立安全开关与域级熔断（不阻断查证/撤销/对账）；先走通 1 条 PG 写暗态全路径 | 两连接交叉撤权、双实例同业务键不同候选 ID、三处崩溃窗口演练全绿；回退保留兼容读端与栅栏 |
| **PR-5a / 5b** | PR-4 | **PR-5a**：上线唯一新 L0 读 `org.self.permissions`（planned）+ 29 项存量读 L0（`READ ONLY` / 端口替身）逐项取证；<br>**PR-5b**：逐项切换 `preferences.update`、`notifications.read-all`、`mcp.remote.create`；其余 20 项存量写经 Legacy Adapter 接公共门；13 项静态 `low` 升档与既有单测/references 同步更新；单标签「已观察、当前身份且已完成」刷新验收 | 按动作独立开关控制，未证绝不开放；`admin.settings.update` 排除安全键实测拦截 |
| **PR-6** | PR-5b | 开启清单增量 CI 强阻断；独立期望拒绝表 + 谓词移除反例红灯复验；合成哨兵全链路零泄漏扫描；全链路断流+重启+核销+回退演练；汇总个人版 Dogfood 证据包 | **8 条硬退出门槛全部具名机械通过**后方可启动 P1 准入评审；商业版仍须独立放行审批 |

### 7.2 P0 8 条硬退出门槛（具名、含 B4/B5、S1 启用态移出至 P1）

每条门槛须登记**负责人、正向/反例 Test ID、执行命令与环境、预期 DB/外部调用计数、失败归因、留存产物与回退下限**；8 条全部机械通过方可宣布 P0 退出：

| # | 退出门槛名称 | 主责 PR | 最小机械验收证据与必过红线 |
|---|---|---|---|
| **1** | **ToolBroker 轮次隔离闭合（含 B4/B5）** | PR-1 | 真实 Relay 同 session 双轮 `begin/openAttempt`：A 轮 `ephemeral_turn`/`managed_job`/`daemon_service` 三类独立延迟屏障跨 B 活跃期全部失败且 Master 业务调用 = `0`，旧审批跨轮拒绝；B 轮正例成功，同 attempt `wait` 不丢权；B3 续租不领新权+失败实际销毁+计数归零；B4 显式端口冲突拒+未就绪不签+重绑失效；B5 正向 env 白名单+未列键/不可解析身份/合成登录 profile 哨兵拒绝 |
| **2** | **策略交集、正交组织与独立期望拒绝表** | PR-2b、PR-3、PR-6 | 独立期望拒绝表 + 负例差分矩阵覆盖：`role × orgRole × billingDelegate × billingEnabled × orgStatus × 退组重入/换组织(ABA) × plan(含 org-max/ultra) × model 显式 deny 与 grant 并存 × UID 3 / 非 UID 3 admin / dogfood / prod / 服务关闭`；在发现/执行/历史三路均断言 `oc-system` 权限严格不宽于 HTTP，治理域零自动决策 |
| **3** | **双状态机、撤权写点与 3 路救援闭合** | PR-2b、PR-3 | 覆盖 §2.4 全部 18 行写点及 `A→∅→A` / `A→B→A` / 暂停恢复 ABA：撤权先于提交零新效果，提交先于撤权保留事实且限披露；原 turn 正常结束不杀 `prepared` 提案；未知普通/`admin.*`/下架 ID 零敏感详情；下架后历史 `unknown` 经 Native/Web 独立救援通道可核销不因 `detail.previewHash` 受阻；跨会话 `result`/`lookup-by-key` 拒绝 |
| **4** | **PG 唯一权威、事务锁序与禁止效果红线** | PR-4、PR-5b | 两连接交叉撤权同步屏障、双实例同业务键不同候选 ID 并发写仅产 `1` 业务效果 / `1` 正回执 / `1` 业务审计（异参/换租户 `CONFLICT`）；`mcp.remote.create` HTTP 与 Agent 并发配额零超额；无正回执不可证死时保持 `unknown`+告警；P0 外发全档（含 `alerts.channel.test`）、容器业务写、支付/提现、治理代审批效果数恒为 `0` |
| **5** | **L0 纯读、13 `low` 升档、23 写公共门与合成哨兵** | PR-5a/5b、PR-6 | 29 存量读 + `org.self.permissions`（≤512B、0 活拒、多活拒+告警）逐项过 PG `READ ONLY` 或端口替身零写/零 `ensureContainerReady` 断言；13 项静态 `low` 全部绑定裁决且 23 项存量写全过公共安全门；向 API/错误/预览/回执/审计/日志/分享注入合成密钥与能力链接哨兵，断言零泄漏；不可直接写来源断言业务表零变更 |
| **6** | **UI 最小隔离反例（S1 启用态已移 P1）** | PR-0、PR-6 | P0 全关且未注册 UI 3 字段运行旁路：断言对伪造旁路附件、伪造/嵌套/流式 `platform_handoff` 块、只读/分享/切号场景做到**无传输、无渲染、无网络请求**（不借 `ReadOnlySystemActionsBoundary` 推导新卡安全）。*(注：UI 3 字段 opt-in 接线与完整 `platform_handoff` 启用态正反例正式移入 P1 准入门)* |
| **7** | **3+1 兼容切片、首包丢失、V1/V2 与回退下限** | PR-3、PR-4、PR-5b | 52 项存量逐项兼容差分回归 + 3 项试迁写 + `org.self.permissions` 全绿；CLI↔Relay↔Master 8 组合 + 旧 Web/Native 读新单通过；首包丢失经 `lookup-by-key` / `result --request-id` 精确查证，区分纯读超时/已知无效果/提交不明；HTTP 200 内 `failed`/`unknown` 正确解析；回执 ≤8 KiB UTF-8 且正常与 `reconcile` 逐字节同形；单标签「已观察、当前身份且已完成」刷新通过；安全开关停写后不阻断查证/撤销/对账，演练回退至兼容读端下限版本 |
| **8** | **动作级清单门禁、反例红灯与故障恢复演练** | PR-0、PR-6 | [action-parity-inventory.json](../arch/action-parity-inventory.json) 覆盖全量基线并深度闭合新增与关键域，零新增 `unresolved`，全部 `exempt_internal` 带 `owner + reason + expiresAt`；隔离 fixture 移除必需主体谓词实测 CI 非零退出、恢复后二次全绿；完成一次真实「提交期断流 → 进程重启 → PG 正回执核销 / 无回执悬置告警」全链路演练并留存前后证据包 |

### 7.3 Dogfood（个人版）vs Production（商业版）独立放行边界

依据 [sandboxAndRemotePoolModule.ts](../packages/commercial/src/bootstrap/modules/sandboxAndRemotePoolModule.ts#L77-L95)、[L272-L288](../packages/commercial/src/bootstrap/modules/sandboxAndRemotePoolModule.ts#L272-L288)（注意该装配门为整体开关，**不可直接当作“只停写不停查证/撤销/对账”的细粒度熔断开关**，须在 PR-4 建独立域级写熔断），明确区分两套放行审批：

1. **个人版 Dogfood（`selfhost / dogfood`）**：
   - 放行条件：8 条硬退出门槛全部机械通过 + 显式锁定当前启用 flavor 环境；
   - 范围：验证 P0 底座、3+1 切片、23 写公共门、单标签刷新与故障恢复；仅允许 UID 3 观测既有治理审批卡（禁代批）。
   - **吞吐实测口径纠偏（D2）**：P0 退出后仅据实测报告已完成的「纯读」与「单连接 PG 写」单位吞吐人日；P0 明禁的「跨系统异步命令（P2-B）」与「特权/资金审批（P2-C/P3）」标为 `unknown`，分别在各自试点后实测估算。
2. **商业版生产（`prod`）独立放行门禁**：
   - **个人版 Dogfood 通过绝不自动授予商业版放行权**；
   - 商业版放量前必须单独通过：① 多租户/跨组织正交权限与 ABA 负例差分矩阵；② 套餐（含 `org-max`/`ultra`）与模型显式 `deny` 优先一致性核验；③ 合成哨兵全链路零泄漏扫描；④ 双实例跨连接并发与 `unknown` 人工 SLA 演练；⑤ 独立域级写熔断开关实测（停写不断查证/撤销/对账）+ 商业版独立变更审批签字。
