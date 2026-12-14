# 用户偏好设置与统一设置中心

## 界面结构（忠于线上）
设置中心是居中浮层弹窗（`openSettings(section)`，**不是** `/settings` 独立路由），左侧支持关键词搜索并分为四组：
- **账户**：`账户`、`用量与计费`
- **设置**：`通用`（外观主题、默认模型与思考深度、智能交互与输入预测、隐私与助手、发送键与字号、通知提醒）、`记忆`（长期记忆/关于我/项目记忆 + Auto-Dream）、`快捷键`（桌面端支持自定义键位录制）
- **开发者与集成**：`开发者 API`（按权限可见）
- **其他**：`反馈`、`关于`

## 设备本地项 vs 账号同步项
- **仅本设备生效（localStorage，不可通过 `preferences.update` 修改，也不要声称跨端同步）**：发送键（`Enter` / `⌘+Enter` 或 `Ctrl+Enter`）、字号（默认/大号）、浏览器桌面通知权限。
- **跨端同步项**：由 `preferences.read` 读取，经 `preferences.update` 修改。
- 通道说明：邮件通知与 QQ 主动推送按实际服务状态可用；旧版微信/Telegram 未接通开关不推荐主动诱导开启；全面优化已下线（仅留存量关闭入口），注意区分「Auto-Dream 自动学习记忆」。

## 运行时操作与确认流
1. **只读**：`oc-system read preferences.read --args '{}'`（改设置前先读当前值）。
2. **修改（`preferences.update`，参数 `{"patch": {...}}`）——P0 全量中风险需确认（`riskTier: "medium"`，仅 `oc-system prepare` + 确认卡，严禁调 `apply`）**：
   - 所有跨端偏好字段（包括 `theme`、`intelligent_ui`、`input_prediction`、`system_assistant_recommendations`、`hotkeys`、`notify_email`、`notify_telegram`、`qq_proactive_push`、`wechat_show_tool_calls`、`wechat_proactive_push`、`default_model`、`default_effort`、`default_swarm_mode`、`running_send_behavior`、`auto_dream_enabled`、`auto_optimizer_enabled`、`enabled_plugins`、`disabled_plugins`、`system_assistant_profile`）均须走 `oc-system prepare` 生成确认卡：
     - 示例：`oc-system prepare preferences.update --args '{"patch":{"theme":"dark"}}' --request-id <唯一ID>`，随后输出 `system_action` 确认卡由本人在浏览器确认。
     - 执行期消费冻结规范补丁与版本 CAS，期间偏好变化会触发 `CONFLICT` 需重新确认。
- IUI、输入预测、推荐开关彼此独立，绝不捆绑开启。用户只问设置在哪时仅导航，不擅自修改。
