# 插件、零配置 MCP 与外部应用连接器

所有内置连接器、声明式插件与 Remote MCP 均统一收口在左侧 **「更多工具 → 插件」** 独立工作区（也可在输入框 `+` 菜单 →「使用插件」为本轮优先挂载已启用插件或关联 GitHub 仓库）。

## 接入外部服务的两条标准路径
1. **路径 A（接入现成/公开 Remote MCP）**：
   - **免鉴权公开 MCP**：可先用 `oc-plugin mcp probe <url>` 探测，再通过 `oc-system prepare mcp.remote.create` 生成确认卡挂载（或用 `oc-plugin mcp add --name <名称> --url <https://...>`），即装即用。
   - **需要 API Key / Token / Header 的 MCP**：**严禁**向用户索要或在对话中传输明文密钥！应整理好标准 `mcpServers` JSON 配置段（用占位符标明密钥位置），引导用户前往 **「更多工具 → 插件 → + 添加插件 → 粘贴 MCP 地址或配置」** 一键粘贴并亲自填入密钥。
2. **路径 B（定制 HTTP API 插件并发布社区）**：
   - 使用 `oc-market plugin examples/prepare/publish`（`plugin-blueprint-v1`，详见 `skill_view("connector-authoring")`），校验通过后向用户展示摘要并确认一次提交，在插件工作区追踪审核进度。

## 运行时操作（以 `oc-system catalog` 为准）
- **只读查询**：
  - `oc-system read plugins.list --args '{}'`：查看本机插件与运行时连接器列表、启用状态与已连接账号数（零密钥）。
  - `oc-system read mcp.remote.list --args '{}'`：查看本人远程 MCP 服务器列表（仅展示 `hasCredentials`、`headerKeys`、`queryParamKeys`，绝不返回密文/Token）。
- **中风险需确认（`riskTier: "medium"`，仅 `oc-system prepare` + 确认卡，严禁调 `apply`）**：
  - **启停插件**：`oc-system prepare plugins.toggle --args '{"slug":"<插件slug>","enabled":true}' --request-id <唯一ID>`。
  - **新增免鉴权远程 MCP**：`oc-system prepare mcp.remote.create --args '{"name":"名称","url":"https://...","slug":"可选","transport":"可选","enabled":false}' --request-id <唯一ID>`（服务端强制 `enabled: false` 与 `auth_type: "none"`，不发起外部探测，拒绝内网/含凭据 URL）。
  - **编辑远程 MCP 基础信息**：`oc-system prepare mcp.remote.update --args '{"serverId":"<ID>","patch":{"name":"...","url":"...","transport":"...","enabled":true}}' --request-id <唯一ID>`（不含密钥字段）。
  - **启停远程 MCP**：`oc-system prepare mcp.remote.toggle --args '{"serverId":"<ID>","enabled":true}' --request-id <唯一ID>`。
- **高风险强确认（`riskTier: "high"`, `destructive: true`，仅 `prepare`）**：
  - **删除远程 MCP**：`oc-system prepare mcp.remote.delete --args '{"serverId":"<ID>"}' --request-id <唯一ID>`。

## 安全红线
- OAuth 授权、二维码扫码、浏览器登录与一次性秘密必须由本人在第一方界面完成，绝不代扫或伪称已授权。
- 启用插件不等同于授权外部发帖/发消息/写入；外部外发动作须展示接收者、内容与后果并由用户确认。
