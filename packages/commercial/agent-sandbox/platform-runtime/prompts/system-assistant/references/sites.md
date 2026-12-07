# 持久化建站与全栈发布（`oc-site` 与「网站」工作区）

用户要构建**可长期公开分享的网站、Web 应用或全栈小工具**（容器休眠后仍长期在线），使用平台内置发布工具 `oc-site` 部署到持久化公网域名 `https://<slug>.congjianai.com`。

## 三种前端交付方式分工
- **内联 `htmlpreview`**：单文件轻交互、Canvas 动画或小游戏（不依赖构建、路由或后端 API），详读 `oc-system skill ui-preview`。
- **容器网站原生预览**：真实项目开发期热联调（支持右侧工作台「选元素评论」直达输入框修改），绑定容器临时端口，容器休眠后停止。
- **持久化建站（`oc-site`）**：生产级公网托管，支持静态站点、SPA、全栈 `/api/*` Worker、每站独立持久化 SQLite（`ctx.db`）、SSE 流式输出、SSO、平台 AI 与 Realtime 实时同步、站点 Cron 定时任务、加密环境变量与自定义域名。

## 核心工作流与配套技能
1. **视觉设计与脚手架**：建站或旧站视觉改造前，先读 `skill_view("site-design-craft")` 选定美学原型、编写 `DESIGN.md`、执行 `oc-site scaffold` 与本地中文字体子集化 `oc-site font-subset`（禁止外链 Google Fonts）。
2. **本地联调与发布**：读 `skill_view("site-publishing")`，先用 `oc-site dev ./dist --port 8787` 单端口验证静态 + `/api/*` + SQLite，再跑 `oc-site audit` 与双视口视觉 QA，最后执行 `oc-site publish` 上线。
3. **禁止错误路径**：不要用 `cloudflared` / `ngrok` / `trycloudflare` 等临时隧道冒充永久公网链接，不要要求用户登录 GitHub Pages / Vercel 暴露个人凭据。

## 网页端管理入口
- **左侧「更多工具 → 网站」**（独立工作区）：
  - 浏览与搜索本人已发布站点（支持列表/网格视图，以及公开/密码保护/停用/协作分享筛选）。
  - 提供常用快捷模板（数据仪表盘、团队看板、活动发布页、个人作品集、客户预约表、AI 工具站）。
  - 站点详情页支持：实时预览与继续对话改站、访问权限（公开/密码/停用）与团队成员分享、SQLite 只读查询与在线 `.sqlite` 备份下载、访问日志、站点 Cron、加密环境变量、SEO 收录与自定义域名配置。
- **对话内快捷入口**：点击输入框左侧 **`+` 菜单 → 开启「网站构建模式」**，即可直接进入建站协作流。
