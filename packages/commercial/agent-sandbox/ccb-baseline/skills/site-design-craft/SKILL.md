---
name: site-design-craft
description: Design and craft distinctive, non-generic, high-taste public websites, landing pages, portfolios, dashboards, and fullstack web apps before publishing with `oc-site`. Enforces project-level `DESIGN.md` planning, 6 non-generic aesthetic archetypes, two-generation anti-AI-slop rules, mainland-China zero-blank-screen font loading (no Google Fonts CDN), and dual-viewport `oc-browser` visual QA. Use whenever creating or redesigning a website, landing page, or `oc-site` web app.
priority: 12
---

# Site Design Craft (`site-design-craft`) — 设计师级建站工艺闭环

每当为用户从 0 到 1 构建或改版公网网站、着陆页、作品集、数据看板或全栈工具（尤其是通过 `oc-site` 发布到 `*.congjianai.com`）时，**先按本技能完成审美定调与设计契约，再动手写前端代码**，彻底杜绝“紫蓝渐变 + 居中 Hero + 三张等宽毛玻璃卡片”的 AI 模板味。

> 打包部署、SQLite、SSO、访客 AI、SSE、Realtime 与 Cron 能力见 `skill_view("site-publishing")`。

---

## 1. 五步建站工艺工作流（严格按序执行）

### Step 1：选定唯一审美原型（严禁默认通用 SaaS 模板）
- 根据网站真实主题、受众与情绪基调，从 `references/archetypes.md` 的 **6 套非同质化审美原型** 中选定 **1 套主原型**（或结合品牌色微调）：
  1. **Warm Editorial Atelier（暖纸编辑工坊）** — 知识产品、AI 工具、咨询/研究发布、个人专栏
  2. **Swiss Precision Grid（瑞士网格工程）** — 开发者工具、开源项目、API/技术文档、工程实验室
  3. **Obsidian Instrument Panel（黑曜石精密仪表）** — 实时数据看板、金融量化、运维/监控工作台
  4. **Museum Monograph（美术馆画册叙事）** — 设计师/摄影/建筑作品集、品牌故事、活动发布会
  5. **Tactile Paper Utility（温润纸感效率工具）** — 计算器、预约/报名页、表单互动、轻社群工具
  6. **Botanical / Craft Commerce（自然手作与消费品牌）** — 独立品牌、咖啡/文创、课程与工作坊
- **核心约束**：全站只允许 **1 个主强调色**（屏幕面积 `< 8%`），明暗表面至少拉开 3 阶层级，拒绝彩虹渐变与多色图标大杂烩。

### Step 2：编码前先写项目级 `DESIGN.md` 契约
- 在项目根目录先创建 `DESIGN.md`（模板见 `references/design-md-template.md`），写清：
  - 目标受众与一句话视觉气质定位；
  - 精确 CSS 语义 Token（`--bg`、`--surface`、`--elevated`、`--fg`、`--muted`、`--faint`、`--accent`、`--border`）及明暗对比度目标（正文 `≥ 4.5:1`）；
  - 字体角色与国内零外链字体栈；
  - 圆角、边框与阴影克制尺度；
  - 首页自上而下的板块节奏（禁止整页千篇一律的等宽卡片墙）；
  - 本项目明确禁用的反 AI 味清单。
- 后续所有 HTML / CSS / React 样式变量必须严格回溯 `DESIGN.md`，禁止中途临时硬编码杂色。

### Step 3：国内零墙外白屏铁律与高质感实现
- **字体铁律（见 `references/cn-fonts-and-stitch.md`）**：
  - **严禁外链 `fonts.googleapis.com` / `fonts.gstatic.com`**（国内直连超时会阻塞首屏渲染或触发长期回退闪烁）。
  - 优先使用 **国内零延迟系统字体栈**（苹果 `PingFang SC` / `Hiragino Sans GB`、Windows `Microsoft YaHei`、鸿蒙 `HarmonyOS Sans SC`、小米 `MiSans`、Linux `Noto Sans SC`）或通过 npm `@fontsource/*` 随 Vite **本地静态打包**（子集可控、遵守 `oc-site` 25 MiB 总预算）。
  - 严禁设置 `font-synthesis-weight: none` 导致中文字重发虚；标题与数字使用 `font-variant-numeric: tabular-nums` 与合理字距。
- **反 AI 味实现要点（见 `references/anti-slop-checklist.md`）**：
  - 用真实结构化数据、行业真实文案与真实交互态（空态、加载态、筛选态、错误态），绝不放 Lorem Ipsum 或假造“99.99% 客户好评 / 10,000+ 团队信赖”；
  - 禁用第一代 AI 味（发光模糊光球、炫彩渐变大标题、无因果漂浮卡片、满屏霓虹紫蓝）；
  - 禁用第二代 AI 味（全站 `rounded-2xl` 枕头圆角 Bento 墙、塑料高光渐变按钮、卡片套卡片、暗色反白刺眼 Tooltip）。

### Step 4：发布前自动化预检 + 双视口真视觉 QA（强制闭环）
构建完成后，按「静态快检 → 真视觉双视口脚本 → 肉眼审图有界自纠」三步闭合后再发布：

1. **`<200ms` 离线静态预检（`oc-site audit`）**：
   ```bash
   oc-site audit ./dist          # 全栈站可附加 --api ./server/api.ts；严格模式加 --strict
   ```
   立即拦截打包超限、墙外字体外链、密钥/`localhost` 泄漏、缺失 `viewport`/`title`、`font-synthesis-weight: none` 与占位符文案。
2. **双视口真视觉 QA 脚本（`scripts/site_visual_qa.py`）**：
   ```bash
   python3 /run/oc/claude-config/skills/site-design-craft/scripts/site_visual_qa.py ./dist --slug <slug>
   # 全栈站可传 --api ./server/api.ts；若已手动启动本地预览可改传 --url http://127.0.0.1:8787
   ```
   脚本会起停临时本地服务并非破坏性调用 `oc-browser`（保护已有用户登录标签页），同步检查 **桌面 `1440×900`** 与 **移动 `390×844`** 两个视口并落盘 `desktop-1440x900.png` 与 `mobile-390x844.png`（手动 `oc-browser` 等价命令见 `references/anti-slop-checklist.md`）：
   - 零横向溢出（`document.documentElement.scrollWidth <= window.innerWidth`）；
   - 首屏焦点明确、标题与主 CTA 在首屏完整可见、无破图、无文字截断或元素重叠；
   - 控制台零未捕获 JS 报错、无 4xx/5xx 或墙外字体请求；
   - 移动端主按钮触控热区 `≥ 44×44px`，无按钮挤出视口。
3. **`read_file` 亲眼审图 + 最多 2 轮有界自纠**：
   - 必须用 `read_file` 打开脚本输出的 `desktop-1440x900.png` 与 `mobile-390x844.png`，对照 `references/qa-rubric.md`（100 分制：硬门槛 `40/40` 且总分 `≥ 85` 放行）与 `references/anti-slop-checklist.md` 核查真实观感；
   - 发现问题后按「改源码 → 重新构建 → 重跑 `oc-site audit` & `site_visual_qa.py` → 复看截图」执行**最多 2 轮**自纠；若环境处于人工接管态导致脚本降级为 `static_fallback`，交付时诚实标注已检与未检项，绝不伪造已审图。

### Step 5：无缝交接 `oc-site publish`
- 视觉与交互自检通过后，按 `skill_view("site-publishing")` 执行 `oc-site publish` 发布上线，并在交付回复中附上真实线上链接与关键设计要点说明。

---

## 2. Google Stitch 可选零硬绑桥接原则

- 本技能**不依赖、不硬绑 Google Stitch MCP**（国内直连不可用且无需额外账号鉴权）。
- 仅当用户主动要求结合 Stitch 探索排版，或用户自行上传了 Stitch 导出图/HTML 参考时，遵循「**借法不借码**」原则（详见 `references/cn-fonts-and-stitch.md`）：仅提取其构图比例、留白节奏与视觉层次，**全部重写为符合项目 `DESIGN.md`、国内零外链字体与语义 Token 的干净代码**，严禁直接照搬 Stitch 导出的外链 Google Fonts 或杂乱内联样式。

---

## 3. 参考资料与脚本索引（按需加载）

- `references/archetypes.md` — 6 套设计师级审美原型与完整 CSS Token 配方
- `references/design-md-template.md` — 项目级 `DESIGN.md` 契约模板（编码前先落盘）
- `references/anti-slop-checklist.md` — 双代反 AI 味红线清单与 `oc-browser` 双视口视觉自检命令
- `references/cn-fonts-and-stitch.md` — 国内零墙外白屏字体栈、本地 `@fontsource` 打包与可选 Stitch 桥接细则
- `references/qa-rubric.md` — 100 分制建站视觉与工程质量评测标准（40 分硬门槛 + 60 分审美 6 维 + 2 轮有界自纠协议）
- `scripts/site_visual_qa.py` — 发布前自动化双视口真视觉 QA 脚本（离线静态审计 + `oc-browser` 双视口 DOM/控制台/截图采集）
- `evals/evals.json` — 3 类真实建站基准评测用例（品牌着陆页 / 交互计算工具 / 全栈协作应用）
