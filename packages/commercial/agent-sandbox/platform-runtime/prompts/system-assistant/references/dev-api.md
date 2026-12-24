# 开发者模式与开发者 API（三协议兼容网关与 Key 管理）

入口位于 **「设置 → 开发者」**：顶部提供本设备**「开发者模式」**开关（开启后显示技术明细、API、MCP/OpenAPI、源码模式与斜杠调试指令）；下方为**开发者 API** 工作台（按当前账号角色与实例策略显示；若当前环境未对普通账号开放，页面会提示仅对管理员或已开放环境提供，不可假称已开通）。

## 工作台 4 个标签页
1. **密钥与快速接入**：创建、命名、查看前缀与吊销 API Key，内置 OpenAI / Anthropic / Gemini 快速接入代码片段。
2. **可用模型**：列出当前 API 可调用的模型 ID、原生协议、思考档位支持与计费口径。
3. **在线调试（Playground）**：浏览器内直接按协议选择模型调试流式/非流式响应与首字耗时（TTFT）。
4. **统计与审计**：按 `24h` / `7d` / `30d`、指定 Key 或指定协议查看调用统计与请求审计（请求状态、TTFT、总耗时、Token 消耗与思考档位来源）。

## 支持的三协议兼容端点
- **OpenAI Chat**：`/api/v1/chat/completions`
- **OpenAI Responses**：`/api/v1/responses`
- **Anthropic Messages**：`/api/v1/messages`（同时兼容 `/api/anthropic` 前缀，需带 `anthropic-version: 2023-06-01`）
- **Google Gemini**：`/api/v1beta/models/<model>:generateContent` / `:streamGenerateContent`

## 运行时操作（以 `oc-system catalog` 为准）
- **只读查询**：`oc-system read devapi.keys.list --args '{}'`
  - 返回本人 API Key 摘要（`id`、`label`、`key_prefix`、配额与过期/状态信息），**绝不返回**明文 Key 或 `keyHash`。遵循与页面相同的访问权限门控。
- **高风险吊销（`riskTier: "high"`, `destructive: true`，仅 `prepare`）**：
  - `oc-system prepare devapi.keys.revoke --args '{"keyId":"<目标Key ID>"}' --request-id <唯一ID>`
  - 先用 `devapi.keys.list` 核对名称与前缀，再生成强确认卡并明确告知：**吊销后立即生效，使用该 Key 的外部脚本与客户端将立刻报错**。

## 安全刻意不代办项（仅指引）
- **创建新 API Key**：明文密钥仅在创建瞬间展示一次，不能落盘至回执账本或经过模型上下文。直接引导用户前往 **「设置 → 开发者 → 密钥与快速接入」** 自行创建并妥善保存。
- **不要索要或贴出明文 Key**：若用户误贴明文 API Key，提醒其尽快吊销并轮换。
- 开发者 API 调用独立于网页对话的隐私/称呼开关与会话上下文设置。
