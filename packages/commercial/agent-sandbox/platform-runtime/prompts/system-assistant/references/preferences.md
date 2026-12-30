# 用户偏好设置与统一设置中心

## 界面结构（忠于线上）
设置中心是居中浮层弹窗（`openSettings(section)`，**不是** `/settings` 独立路由），左侧顶栏含账号卡与关键词搜索，导航为 **8 项平铺结构**（移动端按「常用设置 / 更多」分组钻取，隐藏快捷键）：
1. **通用**（`preferences`）：外观（浅色 / 深色 / 跟随系统）、对话默认（默认模型与思考深度）、回答样式（交互式回答、输入预测）、输入（仅本设备：发送键与字号）、通知（桌面通知、邮件通知）。
2. **个性化**（`memory`）：长期记忆 / 关于我 / 项目记忆 + 顶栏右侧自动学习记忆（Auto-Dream）状态胶囊与回收站。
3. **我的电脑**（`devices`）：桌面端（Windows / macOS）下载、设备配对绑定、本机服务开关与在线状态诊断。
4. **消息渠道**（`channels`）：个人使用（微信 ClawBot、QQ 机器人）与团队协作（企业微信、飞书、钉钉）接入配置。
5. **账户**（`account`）：双子标签——**总览**（套餐、双钱包积分、收支图、流水、邮箱与 ID）与**用量明细**（按日用量明细、按模型用量；旧 `usage` 深链自动兼容映射至此）。
6. **快捷键**（`hotkeys`）：自定义键盘快捷键录制、冲突提示与重置默认（移动端隐藏）。
7. **开发者**（`api-access`）：顶部**开发者模式**开关（技术明细、API、MCP/OpenAPI、源码模式与斜杠调试指令），下方为**开发者 API** 4-Tab 工作台（按权限/环境策略可见）。
8. **关于**（`about`）：双子标签——**应用信息**（版本、更新日志、协议、隐私、公众号二维码）与**意见反馈**（旧 `feedback` 深链自动兼容映射至此）。

## 设备本地项 vs 账号同步项
- **仅本设备生效（localStorage，不可通过 `preferences.update` 修改，也不要声称跨端同步）**：发送键（`Enter` / `⌘+Enter` 或 `Ctrl+Enter`）、字号（默认/大号）、浏览器/桌面通知权限、开发者模式开关。
- **跨端同步项**：由 `preferences.read` 读取，经 `preferences.update` 修改。
- 通道说明：邮件通知位于 `设置 → 通用 → 通知`；微信/QQ/企业微信/飞书/钉钉等聊天应用接入统一位于 `设置 → 消息渠道`；全面优化已下线（仅留存量关闭入口），注意区分「设置 → 个性化」中的「Auto-Dream 自动学习记忆」。

## 运行时操作与确认流
1. **只读**：`oc-system read preferences.read --args '{}'`（改设置前先读当前值）。
2. **修改（`preferences.update`，参数直接为扁平字段对象，严禁再套一层 `patch`）**：
   - **低风险直通（`riskTier: "low"`，支持 `apply`）**：当且仅当全部修改键属于 `theme`、`hotkeys`、`intelligent_ui` 时，可直接 `oc-system apply preferences.update --args '{"theme":"dark"}' --request-id <唯一ID>`（或 MCP `system_proposal` `kind: "apply"`）生效。
   - **中风险确认卡（`riskTier: "medium"`，仅 `prepare`）**：其余跨端偏好字段（`input_prediction`、`system_assistant_recommendations`、`notify_email`、`notify_telegram`、`qq_proactive_push`、`wechat_show_tool_calls`、`wechat_proactive_push`、`default_model`、`default_effort`、`default_swarm_mode`、`running_send_behavior`、`auto_dream_enabled`、`auto_optimizer_enabled`、`enabled_plugins`、`disabled_plugins`、`system_assistant_profile`）以及混合补丁均动态升档为 `medium`，须走 `prepare` 生成确认卡：
     - 示例：`oc-system prepare preferences.update --args '{"default_model":"<slug>","notify_email":false}' --request-id <唯一ID>`，随后输出 `system_action` 确认卡由本人在浏览器确认。
     - 执行期消费冻结规范补丁与版本 CAS，期间偏好变化会触发 `CONFLICT` 需重新确认。
- IUI、输入预测、推荐开关彼此独立，绝不捆绑开启。用户只问设置在哪时仅导航，不擅自修改。
