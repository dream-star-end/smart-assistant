# `oc-system` 全量操作与风险分层速查

> 运行时请以 `oc-system catalog`（或 MCP `system_proposal` `{"kind":"catalog"}`）返回的本人当前可用目录为准。`--request-id` / `idempotencyKey` 每次新提议使用唯一标识（如 UUID）；断流重试复用同一请求号，先用 `result` / `lookup-by-key` 查询状态。

## 1. 调用模式（优先 MCP `system_proposal`，容器 CLI `oc-system` 同语义）

```bash
# 1) 查看本人可用操作目录（支持分页与过滤）
oc-system catalog --limit 50

# 2) 只读查询
oc-system read <operationId> --args '{"...":"..."}'

# 3) 低风险直通执行（catalog 标注 riskTier === "low" 时放行，无需确认卡）
oc-system apply <operationId> --args '{"...":"..."}' --request-id <唯一ID>
# 注意：对 medium / high 写操作调用 apply 会被服务端 fail-closed 拒绝（CONFIRMATION_REQUIRED），请改用 prepare。

# 4) 中/高风险提议（冻结快照，绝不直接执行）
oc-system prepare <operationId> --args '{"...":"..."}' --request-id <唯一ID>
# 返回 {"proposal": {...}, "reference": {"type": "system_action", "proposalId": "<uuid>"}}
# 回复中原样贴出 ```ui {"type":"system_action","proposalId":"<uuid>"} ``` 请用户确认。

# 5) 查询本人提议/操作结果
oc-system result <proposalId>
oc-system result --request-id <原request-id>
```

---

## 2. 权威操作矩阵（自动生成）

<!-- AUTO-GENERATED:BEGIN operations-matrix -->
> 自动生成自真实 `SystemOperationRegistry`（运行 `npm run sync:system-capabilities` 刷新，严禁手改本区块）。当前总计 **65** 项：只读 **37** 项、低风险直通（`low`）**10** 项、中风险确认卡（`medium`）**11** 项、高风险强确认（`high`）**7** 项。

### 2.1 只读操作（`read`，共 37 项）

| `operationId` | 专题 | 角色 | 风险 | 精确入参（Zod 派生） | 说明 |
|---|---|---|---|---|---|
| `account.profile.get` | account-privacy | `user, admin` | `read` | `{}` | 查看本人账号资料与绑定状态 |
| `admin.models.list` | admin-ops | `admin` | `read` | `{ query?: string, onlyEnabled?: boolean }` | 模型上架开关、仅管理员可见与输入/输出价格 |
| `admin.ops.overview` | admin-ops | `admin` | `read` | `{}` | 平台一键体检（活跃/营收/请求/告警/账号池/容器/待审） |
| `admin.pools.flow-status` | admin-ops | `admin` | `read` | `{}` | 查看 Google Flow 共享接单和配乐状态 |
| `admin.pools.summary` | admin-ops | `admin` | `read` | `{ onlyDegraded?: boolean }` | 订阅账号池状态统计与安全脱敏账号摘要 |
| `admin.settings.list` | admin-ops | `admin` | `read` | `{ onlyOverridden?: boolean }` | 可配置系统设置项的当前值、是否默认与说明（不含任何密钥类设置） |
| `admin.users.lookup` | admin-ops | `admin` | `read` | `{ query: string, limit?: integer }` | 按邮箱/ID/昵称查用户（余额与状态，零敏感字段） |
| `agent.status.get` | account-privacy | `user, admin` | `read` | `{}` | 查看本人运行容器状态 |
| `agents.list` | skills-market | `user, admin` | `read` | `{}` | 查看本人可用智能体 |
| `billing.order.get` | usage-billing | `user, admin` | `read` | `{ orderNo: string }` | 查看本人订单状态 |
| `billing.plans.list` | usage-billing | `user, admin` | `read` | `{}` | 查看本人可用充值方案 |
| `billing.subscription.get` | usage-billing | `user, admin` | `read` | `{}` | 查看本人订阅与余额 |
| `billing.subscription.plans` | usage-billing | `user, admin` | `read` | `{ scope?: "user"\|"org" }` | 查看订阅方案 |
| `billing.usage.report` | usage-billing | `user, admin` | `read` | `{ window?: "24h"\|"7d"\|"30d", project?: "all"\|"none"\|string, includeLedger?: boolean }` | 查看本人用量 |
| `devapi.keys.list` | dev-api | `user, admin` | `read` | `{}` | 查看本人开发者 API Key 列表 |
| `devapi.usage.get` | dev-api | `user, admin` | `read` | `{ window?: "24h"\|"7d"\|"30d", keyId?: string }` | 查看本人开发者 API Key 用量汇总 |
| `mcp.remote.list` | plugins | `user, admin` | `read` | `{ includeTools?: boolean, enabledOnly?: boolean }` | 查看本人远程 MCP 服务 |
| `models.available.list` | models | `user, admin` | `read` | `{}` | 查看本人可用模型与价格 |
| `notifications.count` | sharing-notices | `user, admin` | `read` | `{}` | 查看未读通知数 |
| `notifications.list` | sharing-notices | `user, admin` | `read` | `{ unreadOnly?: boolean, limit?: integer, offset?: integer, includeBody?: boolean }` | 查看站内通知 |
| `org.invitations.list` | organization-admin | `user, admin` | `read` | `{ status?: "pending"\|"all", limit?: integer }` | 查看当前活跃组织待处理邀请（仅管理员/所有者，不含令牌） |
| `org.members.list` | organization-admin | `user, admin` | `read` | `{ limit?: integer, status?: "active"\|"suspended"\|"all" }` | 查看当前活跃组织成员列表（脱敏） |
| `org.self.permissions` | account-privacy | `user, admin` | `read` | `{}` | 查看本人在当前活跃组织中的权限边界 |
| `org.summary.get` | organization-admin | `user, admin` | `read` | `{}` | 查看当前活跃组织概要、席位统计与本人角色 |
| `org.teams.list` | organization-admin | `user, admin` | `read` | `{ limit?: integer }` | 查看当前活跃组织团队列表 |
| `plugins.list` | plugins | `user, admin` | `read` | `{}` | 查看插件与连接器状态 |
| `preferences.read` | preferences | `user, admin` | `read` | `{ keys?: enum(20)[] }` | 查看偏好设置 |
| `project.assets.list` | projects-files | `user, admin` | `read` | `{ projectId?: string\|null, q?: string, source?: "upload"\|"output", limit?: integer }` | 查看本人项目资产 |
| `projects.deleted.list` | projects-files | `user, admin` | `read` | `{}` | 查看本人可恢复项目 |
| `projects.get` | projects-files | `user, admin` | `read` | `{ projectId: string, includeInstructions?: boolean }` | 查看本人项目详情 |
| `projects.list` | projects-files | `user, admin` | `read` | `{}` | 查看本人项目 |
| `sessions.list` | sessions-goals | `user, admin` | `read` | `{ limit?: integer, before?: integer, includeArchived?: boolean }` | 查看本人会话 |
| `sessions.model.get` | models | `user, admin` | `read` | `{ sessionId: string }` | 查看会话保存的模型 |
| `sessions.search` | sessions-goals | `user, admin` | `read` | `{ q: string, limit?: integer, includeArchived?: boolean, projectId?: string\|null, includeSnippet?: boolean }` | 搜索本人会话 |
| `sessions.workspace-policy.get` | projects-files | `user, admin` | `read` | `{ sessionId: string }` | 查看会话工作区策略 |
| `skills.catalog.search` | skills-market | `user, admin` | `read` | `{ query?: string, kind?: "skill"\|"agent"\|"connector", limit?: integer }` | 搜索平台技能与专家市场公开条目 |
| `skills.installed.list` | skills-market | `user, admin` | `read` | `{ kind?: "skill"\|"agent"\|"connector" }` | 查看本人已安装的技能与扩展 |

### 2.2 低风险直通写操作（`riskTier: "low"`，支持 `apply` 直通，共 10 项）

> 注：`preferences.update` 仅在全部修改键属于 `theme` / `hotkeys` / `intelligent_ui` 时为 `low` 直通；包含其他偏好键或混合补丁时服务端动态升档为 `medium`（需走 `prepare` 确认卡）。

| `operationId` | 专题 | 角色 | 风险 | 精确入参（Zod 派生） | 说明 |
|---|---|---|---|---|---|
| `admin.pools.antigravity-reverify` | admin-ops | `admin` | `low` | `{ profileId: string }` | 重新授权并复验远端反重力 |
| `admin.pools.flow-enable` | admin-ops | `admin` | `low` | `{ slot: unknown, music: boolean, recoverOnce: boolean }` | 验证并恢复已登记的 Google Flow 服务账号 |
| `notifications.mark-read` | sharing-notices | `user, admin` | `low` | `{ messageId: string }` | 将通知标为已读 |
| `notifications.read-all` | sharing-notices | `user, admin` | `low` | `{}` | 将本次未读通知全部标为已读 |
| `preferences.update` | preferences | `user, admin` | `low` | `{ theme?: "light"\|"dark"\|"auto"\|null, default_model?: string\|null, default_effort?: "low"\|"medium"\|"high"\|"xhigh"\|"max"\|null, default_swarm_mode?: boolean\|null, running_send_behavior?: "steer"\|"queue"\|"interrupt"\|null, notify_email?: boolean\|null, ... (+13 fields) }` | 更改偏好设置 |
| `projects.create` | projects-files | `user, admin` | `low` | `{ name: string, color?: string\|null, instructions?: string\|null }` | 新建项目 |
| `projects.restore` | projects-files | `user, admin` | `low` | `{ projectId: string }` | 恢复已删除项目 |
| `projects.update` | projects-files | `user, admin` | `low` | `{ projectId: string, patch: { name?: string, color?: string\|null, instructions?: string\|null, pinned?: boolean, archived?: boolean, sortOrder?: integer, boardProjectId?: string } }` | 修改项目信息 |
| `sessions.archive.update` | sessions-goals | `user, admin` | `low` | `{ sessionId: string, archived: boolean }` | 归档或取消归档会话 |
| `sessions.project.move` | sessions-goals | `user, admin` | `low` | `{ sessionId: string, projectId: string\|null }` | 将会话移入或移出项目 |

### 2.3 中风险确认卡写操作（`riskTier: "medium"`，仅 `prepare`，共 11 项）

| `operationId` | 专题 | 角色 | 风险 | 精确入参（Zod 派生） | 说明 |
|---|---|---|---|---|---|
| `admin.alerts.ack` | admin-ops | `admin` | `medium` | `{ ruleId: string }` | 确认（认领）正在触发的告警规则 |
| `admin.pools.reset-cooldown` | admin-ops | `admin` | `medium` | `{ accountId: string }` | 解除订阅账号冷却并恢复调度 |
| `devapi.keys.update` | dev-api | `user, admin` | `medium` | `{ keyId: string, patch: { label?: string, disabled?: boolean, credit_limit?: string\|integer\|null, expires_at?: string\|null, allowed_models?: string[]\|null, rpm_limit?: integer\|null } }` | 修改开发者 API Key 配置与限额 |
| `feedback.submit` | sharing-notices | `user, admin` | `medium` | `{ description: string, category?: string, sessionId?: string }` | 提交产品反馈 |
| `mcp.remote.create` | plugins | `user, admin` | `medium` | `{ name: string, url: string, slug?: string, transport?: "streamable-http"\|"sse", enabled?: false, auth_type?: "none" }` | 新增远程 MCP 服务 |
| `mcp.remote.toggle` | plugins | `user, admin` | `medium` | `{ serverId: string, enabled: boolean }` | 启用或停用远程 MCP 服务 |
| `mcp.remote.update` | plugins | `user, admin` | `medium` | `{ serverId: string, patch: { name?: string, url?: string, transport?: "streamable-http"\|"sse", enabled?: boolean, clearCredentials?: boolean } }` | 修改远程 MCP 配置 |
| `plugins.toggle` | plugins | `user, admin` | `medium` | `{ slug: string, enabled: boolean }` | 启用或停用插件 |
| `project.assets.update` | projects-files | `user, admin` | `medium` | `{ assetId: string, patch: { name?: string, pinned?: boolean, projectId?: string\|null } }` | 修改项目资产名称、常用标记或归属项目 |
| `sessions.metadata.update` | sessions-goals | `user, admin` | `medium` | `{ sessionId: string, patch: { title?: string, pinned?: boolean } }` | 更改会话名称或置顶 |
| `sessions.model.update` | models | `user, admin` | `medium` | `{ sessionId: string, modelId: string }` | 切换指定会话的模型 |

### 2.4 高风险强确认写操作（`riskTier: "high"`，仅 `prepare`，共 7 项）

| `operationId` | 专题 | 角色 | 风险 | 精确入参（Zod 派生） | 说明 |
|---|---|---|---|---|---|
| `admin.settings.update` | admin-ops | `admin` | `high` | `{ key: string, value: boolean\|number\|string }` | 修改系统设置项（仅限合法白名单、非密钥标量设置） |
| `admin.users.adjust-credits` | admin-ops | `admin` | `high` | `{ userId: string, deltaCents: integer, memo: string }` | 管理员调整用户积分余额（单次不超过 10 万元） |
| `devapi.keys.revoke` | dev-api | `user, admin` | `high` | `{ keyId: string }` | 吊销开发者 API Key |
| `mcp.remote.delete` | plugins | `user, admin` | `high` | `{ serverId: string }` | 删除远程 MCP 服务 |
| `project.assets.delete` | projects-files | `user, admin` | `high` | `{ assetId: string }` | 删除指定项目资产 |
| `projects.delete` | projects-files | `user, admin` | `high` | `{ projectId: string }` | 删除指定项目 |
| `sessions.delete` | sessions-goals | `user, admin` | `high` | `{ sessionId: string }` | 删除指定会话 |
<!-- AUTO-GENERATED:END operations-matrix -->

---

## 3. 安全刻意不代办项（仅指引浏览器亲自操作）

- **创建开发者 API Key**（明文仅创建瞬间展示一次，不可经 LLM 或回执账本存储）→ `设置 → 开发者 → 密钥与快速接入`
- **含认证密钥/Token 的远程 MCP** → 整理带占位符的 `mcpServers` JSON，引导至 `更多工具 → 插件 → + 添加插件 → 粘贴 MCP 地址或配置`
- **付款/充值/订阅/加量包、改密码、第三方 OAuth 绑定解绑、注销账号、上游凭证录入/模型改价/封禁用户等后台高危操作** → 给出对应安全界面路径，绝不索要凭据。
