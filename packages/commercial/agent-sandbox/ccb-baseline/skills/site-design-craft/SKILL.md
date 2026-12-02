---
name: site-design-craft
description: Design and craft distinctive, non-generic, high-taste public websites, local business sites, portfolios, landing pages, interactive utilities, and fullstack web apps before publishing with `oc-site`. Enforces BM25 industry routing (`design_recommend.py`), `site-kind` & 6 zero-question ordinary-user blueprints, project-level `DESIGN.md`, zero-hotlink local WebP visual asset pipeline (`optimize_images.py`), mainland-China zero-blank-screen Chinese typography, Emil Kowalski micro-interactions, 3-generation anti-AI-slop craft floor, and dual-viewport + full-page `oc-browser` visual QA. Use whenever creating or redesigning a website, landing page, or `oc-site` web app.
priority: 12
---

# Site Design Craft (`site-design-craft`) — 普通人一句话出惊艳网站的五步工艺闭环

每当为用户从 0 到 1 构建或改版公网网站、实体门店官网、摄影/设计作品集、着陆页、活动报名页、交互计算器或全栈应用（通过 `oc-site` 发布到 `*.congjianai.com`）时，**严格按以下五步工艺执行**——做到普通人只说一句 15–35 字大白话，无需来回追问、一次直出设计师级成品，且国内直连秒开、零破图、零 AI 模板味。

> 打包部署、SQLite、SSO、访客 AI、SSE、Realtime 与 Cron 能力见 `skill_view("site-publishing")`。以下脚本路径中的 `$SDC` 默认为本技能目录（容器运行路径：`/run/oc/claude-config/skills/site-design-craft`）。

---

## 五步建站工艺工作流（严格按序执行）

### Step 1：BM25 行业路由 → 锁定 `site-kind`、蓝图与差异化色板（`<100ms`）
收到需求后，**先运行本地推荐脚本**（纯 Python stdlib，支持普通人中文/英文一句话，避免所有站点无脑撞车“暖奶油+陶土红”）：

```bash
python3 "$SDC/scripts/design_recommend.py" "<用户原话需求>"
# 连续为同一用户建多个站时，可传 --avoid-group <上次 diversity_group> 防外观撞车；需结构化 JSON 加 --json
```

立即按输出与 `references/domain-blueprints.md`、`references/archetypes.md` 锁定 4 件事：
1. **生意分类 (`site-kind`)**：`place` / `service` / `product` / `portfolio` / `event` / `software` / `utility`（**实体门店/餐饮/民宿严禁暗黑科技风与粒子 Shader**）；
2. **6 类普通人零追问蓝图**：自动补齐对应场景的必选信息架构与防翻车铁律（门店不胡编手机号、活动单源日期防矛盾、作品集统一裁切+分类筛选+全屏 Lightbox、工具首屏直达本体+一键示例+边界防御）；
3. **差异化原型与色板**：全站 **严格单一主强调色（`<8%` 面积）**、明暗表面 `≥3` 阶、全 WCAG AA 对比度达标；
4. **唯一合法视觉载具**：实景摄影（门店/作品集/活动）vs 真实产品界面外壳（软件/SaaS）vs 首屏交互工作区（计算器/工具）。

### Step 2：编码前先落盘项目根目录 `DESIGN.md` 契约
按 `references/design-md-template.md` 在项目根目录创建 `DESIGN.md`（55–90 行），锁定：`site-kind` 与蓝图、精确 CSS 语义 Token（`--bg`/`--surface`/`--elevated`/`--fg`/`--muted`/`--faint`/`--accent`/`--on-accent`/`--border`）、国内零外链字体栈与中文排印标尺、本地图片槽位清单、自上而下非重复板块节奏，以及本项目硬禁令。后续代码严禁临时硬编码杂色。

### Step 3：零外链真实视觉资产闭环（生图/本地化 → WebP 压图落盘）
凡需真实照片/氛围图/作品集样片的场景，**必须按 `references/visual-assets-pipeline.md` 在构建期落盘本地 WebP 至 `public/images/`（或 `./images/`）**：
1. **三级获取通道（不瞎猜、不死等）**：
   - 先试 `mmx image generate --prompt "..." --aspect-ratio 16:9 --n 1 --out raw-images/hero.jpg`（余额不足约 2s 快速失败即切下一级）；
   - 再视在线状态试 `oc-muse image "<prompt>" --orientation landscape --format webp --timeout 35 --json`（若报 `MUSE_BRIDGE_OFFLINE` / `MUSE_NOT_ENABLED` 立即切换）；
   - 若平台生图通道暂不可用，构建期通过 Wikimedia Commons API 拉取 **CC0 / Public Domain / CC-BY** 高清摄影图至临时目录 `raw-images/`（页脚末尾保留 1 行简洁署名，压完删除 `raw-images/`）。
2. **强制 Pillow WebP 压图与预算校验**：
   ```bash
   python3 "$SDC/scripts/optimize_images.py" ./raw-images --output ./public/images --manifest ./public/images/manifest.json --json --strict
   # 需统一作品集/卡片裁切比例时附加 --aspect 3:2 或 --aspect 4:3
   ```
   硬预算：**Hero `≤250KB`**、**作品集 Gallery `≤220KB`**、**卡片图 `≤120KB`**、**缩略图 `≤60KB`**。
3. **绝对红线**：**严禁部署产物直连 `images.unsplash.com`、`images.pexels.com`、`upload.wikimedia.org`、`image.pollinations.ai`**；严禁拿纯色块、emoji 或潦草手绘 SVG 充当真实照片；介绍软件时必须用干净 HTML/CSS 画出**真实可见的产品窗口外壳**。

### Step 4：中文排印标尺 + 微交互工艺 + 三代反 AI 味实现
1. **国内零白屏字体与中文排印（见 `references/cn-fonts-and-stitch.md`）**：
   - **严禁外链 `fonts.googleapis.com` / `fonts.gstatic.com` / `use.typekit.net`**，**严禁 `font-synthesis-weight: none`**；
   - 西文字体放 fallback 链最前，汉字落全平台中文栈；正文 `16–18px`、长文 `max-width: 36em`（28–34 字）、行高 `1.65–1.85`、`line-break: strict`、`text-wrap: balance`、数据强制 `tabular-nums`，不对中文设 `italic` 或 `-0.05em` 过负字距。
2. **微交互物理手感（见 `references/anti-slop-checklist.md`）**：
   - 高频动作零动画，低频过渡 `<300ms`，统一强 `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`（禁用 `ease-in`）；
   - 主按钮必加 `:active { transform: scale(0.97); }`，Popover `transform-origin` 指向触发器且不从 `scale(0)` 出现；
   - **严禁 `transition: all`**；悬停放大包裹在 `@media (hover: hover) and (pointer: fine)`；尊重 `prefers-reduced-motion`；主题化 `::selection` 与 `:focus-visible`。
3. **三代反 AI 味与 Craft Floor**：
   - 禁第一代（紫蓝霓虹、模糊光球、渐变大字、无因果漂浮、假数据）；
   - 禁第二代（枕头圆角 Bento 墙、塑料高光按钮、卡片套卡片、幽灵卡双叠重阴影与粗边框、工具站首屏堆营销废话）；
   - 禁第三代（无脑默认暖奶油+陶土红、正文/标题用 emoji 充当图标、无意义 `01/02/03` 编号卡、每节强加全大写眉标、圆角左彩条、**首屏之后退化为连续两屏三栏文字卡片墙**）；
   - **全交互真实可用**：零 `href="#"` 死链、零无响应孤立按钮、所有表单带字段校验与真实 DOM 成功回执（需持久化时接 `oc-site` SQLite）。

### Step 5：增强版预检 + 真视觉多图审阅（≤2 轮自纠）→ `oc-site publish`
1. **`<200ms` 离线静态预检**：
   ```bash
   oc-site audit ./dist          # 全栈站附 --api ./server/api.ts；严格模式加 --strict
   ```
   拦截打包超限、墙外字体、海外图床、密钥/`localhost` 泄漏、缺失 `viewport`/`title`、`font-synthesis-weight: none`、死链与占位文案。
2. **双视口 + 长图真视觉 QA**：
   ```bash
   python3 "$SDC/scripts/site_visual_qa.py" ./dist --slug <slug>
   # 全栈站加 --api ./server/api.ts；已启预览可传 --url http://127.0.0.1:8787
   ```
   非破坏性使用 `oc-browser`（保护已有用户标签页，严禁全局 `oc-browser close`），同步核查桌面 `1440×900`、整页/中下屏、移动 `390×844` 溢出、破图、死链、假表单/交互冒烟、全页 WCAG AA 对比度、反 AI 味指标与控制台零报错。
3. **`read_file` 亲眼审图 + 有界自纠（最多 2 轮）**：
   - 必须用 `read_file` 打开脚本产出的桌面首屏图、整页/中下屏图与手机端截图，按 `references/qa-rubric.md`（硬门槛 `40/40` 且总分 `≥ 85/100`）核验；
   - 不达标则定点修复 → 重建 → 重跑 `oc-site audit` & `site_visual_qa.py` → 复看截图（**最多 2 轮**）；若降级为 `static_fallback`，交付时诚实披露已检与未检项。
4. **交接发布**：通过后按 `skill_view("site-publishing")` 执行 `oc-site publish`，交付附上真实线上链接与关键设计要点。

---

## Google Stitch 零硬绑桥接原则

- 本技能**不依赖、不硬绑 Google Stitch** MCP（国内直连不可用且无需额外账号鉴权）；仅当用户主动上传 Stitch 导出图或参考时遵循「借法不借码」（详见 `references/cn-fonts-and-stitch.md`），全部按本项目 `DESIGN.md` 与国内零外链字体栈重写。

---

## 参考资料、数据与脚本索引（按需加载）

- `scripts/design_recommend.py` — `<100ms` 纯 stdlib 中英双语 BM25 行业设计推荐器（读取 `references/industries.json`、`references/blueprints.json`、`references/cn-font-presets.json`、`references/palettes.csv`）
- `scripts/optimize_images.py` — Pillow 自动缩放、可选居中裁切、WebP 压图与体积预算校验脚本
- `scripts/site_visual_qa.py` — 发布前自动化双视口 + 长图真视觉 QA 脚本（含 `_qa_dom_probes.py` / `_qa_playwright_runners.py` 辅助模块）
- `references/domain-blueprints.md` — `site-kind` 生意分类、9 条版式铁律与 6 类普通人零追问蓝图
- `references/visual-assets-pipeline.md` — 容器实测生图/开放许可本地化通道、压图预算与零海外图床铁律
- `references/archetypes.md` — 6 套非同质化审美原型、多色变体与防撞车指南
- `references/design-md-template.md` — 项目级 `DESIGN.md` 契约模板
- `references/cn-fonts-and-stitch.md` — 国内零墙外白屏字体栈、中文排印标尺与 Stitch 零硬绑桥接
- `references/anti-slop-checklist.md` — 三代反 AI 味红线、Emil 微交互频率表与 `oc-browser` 自检协议
- `references/qa-rubric.md` — 100 分制视觉与工程质量评测标准（40 分硬门槛 + 60 分审美 6 维 + ≤2 轮自纠）
- `evals/evals.json` — 8 类建站评测基准（原 3 个专业长题 + 新增 5 个普通人一句话盲测集）
