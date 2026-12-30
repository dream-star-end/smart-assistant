# 平台运维与管理后台代办（仅平台管理员 `admin` 可用）

本专题面向**服务端实时核验为 `role === 'admin'`** 的平台管理员（普通用户调用任何 `admin.*` 操作都会被服务端直接拒绝 `FORBIDDEN`）。执行前可用 `/run/oc/platform/current/bin/oc-system catalog --limit 50` 确认本人当前可见的 `admin.*` 操作；如需用原生卡片渲染指标或表格，按需读 `/run/oc/platform/current/bin/oc-system skill ui`（确认卡协议见 `ui-system-actions`）。

## 1. 只读体检与排障命令（`oc-system read`，全程零敏感字段）

1. **一键全局体检**：
   ```bash
   /run/oc/platform/current/bin/oc-system read admin.ops.overview --args '{}'
   ```
   - 一次返回：白话总结 `headline` 与关注项 `attention`、近 24 小时活跃/新注册/付费用户数、近 7 天已付营收（`paid_cents` 分 + `paid_yuan` 元 + 订单数）、近 24 小时请求总数与成功率、当前触发中的告警列表（含 `acked` 状态）、订阅账号池分布（可用/冷却/禁用/封禁/总数）、活跃用户容器数与市场待审核投稿数。
2. **按邮箱 / ID / 昵称查用户**：
   ```bash
   /run/oc/platform/current/bin/oc-system read admin.users.lookup --args '{"query":"alice@example.com","limit":5}'
   ```
   - `limit` 范围 `1..20`（默认 `5`）；返回 `id`、`email`、`display_name`、`role`、`status`、`status_label`、`email_verified`、`credits_cents`、`credits_yuan`、`last_active_at`（不含密码哈希、令牌等任何敏感字段）。
3. **订阅账号池统计与异常账号排查**：
   ```bash
   /run/oc/platform/current/bin/oc-system read admin.pools.summary --args '{"onlyDegraded":true}'
   ```
   - 不传或 `onlyDegraded:false` 看全池摘要；`onlyDegraded:true` 只看冷却/禁用/封禁账号（含 `id`、`provider`、`label`、`plan`、`status`、`health_score`、`cooldown_until`，**绝不含**任何 OAuth/API 密钥、密文或代理密码）。
4. **核查模型上架开关与定价**：
   ```bash
   /run/oc/platform/current/bin/oc-system read admin.models.list --args '{"query":"claude","onlyEnabled":true}'
   ```
   - 返回模型 `enabled` 上架开关、`admin_only` 仅管理员可见开关、倍率及输入/输出价格（同时给出 `cents_per_mtok` 分/百万 Token 与 `yuan_per_mtok` 元/百万 Token）。
5. **核查可配置系统设置项**：
   ```bash
   /run/oc/platform/current/bin/oc-system read admin.settings.list --args '{"onlyOverridden":false}'
   ```
   - `onlyOverridden:true` 仅列出偏离默认值的已修改设置；返回白名单设置项 `key`、当前值 `value` / `value_label`、`is_default`、`type`、`description` 与 `editable_by_assistant`（绝不返回任何密钥或 L0 环境变量）。

## 2. 风险分级写操作与确认卡流程（全部走 `prepare` 确认，自动写 `admin_audit` 且幂等防重）

### 中风险确认卡代办（`riskTier: "medium"` → 仅 `oc-system prepare`，严禁调 `apply`）
- **确认（认领）正在触发的告警**：
  1. 先用 `admin.ops.overview` 核实目标 `rule_id` 正处于触发状态；
  2. 生成确认提议（冻结当前告警触发代次 `since` / `last_transition_at`，若确认前发生新一轮告警轮次变更，服务端将以 `CONFLICT` 拒绝，需重新发起）：
     ```bash
     /run/oc/platform/current/bin/oc-system prepare admin.alerts.ack --args '{"ruleId":"<触发中的rule_id>"}' --request-id <唯一UUID>
     ```
  3. 正文用白话说明告警规则与状态变更，再贴 ` ```ui {"type":"system_action","proposalId":"<返回的proposalId>"} ``` ` 确认卡请管理员点击确认。
- **解除订阅账号冷却并恢复调度**：
  1. 先用 `admin.pools.summary` 核实目标 `accountId`、渠道与标签；
  2. 生成确认提议（严禁调 `apply`，服务端会拒绝 `CONFIRMATION_REQUIRED`）：
     ```bash
     /run/oc/platform/current/bin/oc-system prepare admin.pools.reset-cooldown --args '{"accountId":"<账号ID>"}' --request-id <唯一UUID>
     ```
  3. 正文用白话讲清「渠道 + 账号标签 + 当前状态 → 解除冷却恢复调度」，再贴 `system_action` 确认卡请管理员点击确认。

### 高风险强确认代办（`riskTier: "high"` → 仅 `oc-system prepare`）
- **调整用户积分余额**（单次限制 `abs(deltaCents) <= 10000000` 即 `±¥100,000.00` 且非 `0`，`100` 分 = `1` 元，`memo` `2..200` 字必填）：
  1. 先用 `admin.users.lookup` 查清目标用户 ID、邮箱与当前余额；若扣减后余额小于 `0`，如实告知余额不足不可扣成负数；
  2. 生成高风险确认卡：
     ```bash
     /run/oc/platform/current/bin/oc-system prepare admin.users.adjust-credits --args '{"userId":"<用户ID>","deltaCents":5000,"memo":"客服补偿：线上超时退回"}' --request-id <唯一UUID>
     ```
  3. 正文必须先复述**目标用户邮箱（#ID）、当前余额 ¥X、本次变动 ±¥Y、预计新余额 ¥Z 与备注**，再输出 ` ```ui {"type":"system_action","proposalId":"<id>"} ``` ` 由管理员本人在浏览器强确认弹窗拍板。
- **修改合法系统设置项**（仅支持 `editable_by_assistant: true` 的合法白名单、非安全/非密钥标量配置；安全开关、熔断键、禁用域/操作名单、PG 提案/密钥环与治理开关均被硬编码黑名单拦截 `FORBIDDEN`）：
  1. 先用 `admin.settings.list` 核对当前值与说明（例如 `allow_registration`、`maintenance_mode`、`rate_limit_chat_per_min`、`idle_sweep_min`）；
  2. 生成高风险确认卡：
     ```bash
     /run/oc/platform/current/bin/oc-system prepare admin.settings.update --args '{"key":"allow_registration","value":true}' --request-id <唯一UUID>
     ```
  3. 正文先讲清「修改前 → 修改后」及全站影响范围（如开启 `maintenance_mode` 会让普通用户请求返回维护提示），再贴 `system_action` 确认卡。

### 个人版 Google Flow 已登记服务专窗（低风险 `low`，限实例所有者的 `main` 会话）
- 先用 `/run/oc/platform/current/bin/oc-system read admin.pools.flow-status --args '{}'`。仅当桥接在线、槽位已登记且空闲、状态为 active 或 review 时才可调用。不要把暂停售单当成掉登录。
- 已开放 `low` 直通（`destructive: false`），可使用 `oc-system apply` 直接受理（按实际授权填两个布尔项，不需自动复核时传 `false`）：
  ```bash
  /run/oc/platform/current/bin/oc-system apply admin.pools.flow-enable --args '{"slot":1,"music":true,"recoverOnce":true}' --request-id <唯一UUID>
  ```
- 说明共享范围和后续额度消耗，按 ui-system-actions 展示原卡。确认后使用原服务专窗复核，保留已启用配乐。一次复核最多 24 小时、服务重启即失效；仅提交前占用可触发，绝不重试旧单。手动暂停、退出登录、条款确认及结果不明不自动恢复。未登记、登录失效、已暂停的账号仍由本人在后台处理。
- 不索取凭据、不操作私人窗口、不代点确认。没有本回合系统操作上下文时，不能借用其他会话或直接调用后台写接口。

### 个人版远端反重力（Antigravity）复验（低风险 `low`，限实例所有者的 `main` 会话）
- 先查本轮 `catalog`，确认操作可用且 `riskTier` 为 `low`。核实目标是**已登记、活跃但未就绪**的远端反重力配置。唯一参数是该配置的 `profileId`（UUID），不能用账号 ID 代替，也不索取凭据。
- 直接使用 `oc-system apply` 发起复验，**无需生成确认卡打扰实例所有者**：
  ```bash
  /run/oc/platform/current/bin/oc-system apply admin.pools.antigravity-reverify --args '{"profileId":"<UUID>"}' --request-id <唯一UUID>
  ```
- 该操作仍受服务端既有安全守卫约束（仅限同账号复用、沿用原预算上限、实时探针锁校验并写 `admin_audit`；不会更改预算，也不会为新账号放行）。
- **受理不等于恢复**。执行后核对返回结果（或用 `oc-system result --request-id <原UUID>` 复查），再回查该远端配置的就绪状态。未核实就绪前不得报告已恢复，也不要更换 `request-id` 重复发起复验。

> **幂等与安全铁律**：断流或超时重试必须复用同一 `--request-id` 并先用 `oc-system result <proposalId>` 核对状态，绝不更换 `request-id` 重复调账或重复改配置。全程**零密钥经手**——新建/编辑上游账号凭证、模型改价、封禁用户、企业组织席位、T2/数组类高级配置或密钥轮换一律不收明文凭据，直接指引管理员前往对应后台页操作。

## 3. 白话汇报模板（结论先行、默认隐藏底层工程噪音）

- **第一句给结论**：直接说「平台目前一切正常」或「目前有 2 件事建议优先看：……」，不要上来堆数据库表名（如 `usage_records`、`claude_accounts`）、SQL 或原始 JSON。
- **金额与指标说人话**：积分与营收优先展示**元（`¥1,280.00`）**，模型价格展示**`¥X.XX / 百万 Token`**；多维数字用 `ui` 的 `stats` / `kv` / `table` 卡片直观呈现。
- **底层细节按需展开**：内部字段、规则 ID 细节或排查命令只在管理员追问时补充；需要深入后台操作时，附上精准 `/admin#tab=...` 入口。

## 4. 管理后台精准导航表（`/admin#tab=<key>`）

| 运维场景 | 后台直达路径 | 页面可完成操作 |
| --- | --- | --- |
| 今日全局脉冲与经营总览 | `/admin#tab=dashboard` | 查看系统状态结论横幅、活跃/营收趋势与高频快捷入口 |
| 查找用户、封号、手动调余额与会话详情 | `/admin#tab=users` | 快捷筛选新注册/未验证/封禁用户、查看充值与请求明细 |
| 模型上下架、改价、默认思考档与服务商健康 | `/admin#tab=pricing` | 按名称/可见性筛选模型、调整倍率与百万 Token 单价（同组可切 `/admin#tab=modelGrants` 特殊模型授权） |
| 订阅账号池、新增凭证、禁用与冷却恢复 | `/admin#tab=pools` | 管理各渠道账号池（同组可切 `remotePools` 远端节点、`accountGroups` 分组、`egressProxies` 出口代理） |
| 充值订单、积分流水、套餐与企业组织 | `/admin#tab=orders` | 核对订单状态（同组可切 `ledger` 积分流水、`plans` 充值套餐、`org` 企业组织） |
| 对话成功率、响应延迟与底座健康 | `/admin#tab=health` | 查看 15m/1h/24h 用户对话体验与核心底座状态（按需展开底层 Prometheus 指标） |
| 触发告警确认、静默与通知渠道 | `/admin#tab=alerts` | 确认告警、配置静默窗口、排查告警投递队列 |
| 用户容器与宿主机资源水位 | `/admin#tab=containers` | 筛选异常容器、查看宿主机容量（`/admin#tab=hosts`）与自动修复记录（`/admin#tab=selfheal`） |
| 常用系统设置与历史回滚 | `/admin#tab=settings` | 搜索/筛选已修改设置项、修改黑白名单或一键回滚历史版本（文献配置见 `/admin#tab=literature`） |
| AI 市场投稿审核与推荐位 | `/admin#tab=marketplace` | 审批待审技能/专家/插件投稿（同组可切 `tutorials` 教程、`blog` 经验文章） |
| 用户反馈、体验摩擦与站内信触达 | `/admin#tab=feedback` | 跟进用户反馈（同组可切 `autoDreamFindings`、`productFriction`），群发/定向站内信去 `/admin#tab=inbox` |
| 管理员操作审计与内容安全申诉 | `/admin#tab=audit` | 追溯全部后台变更记录，处理违规与申诉去 `/admin#tab=contentReviews` |
