---
name: site-design-craft
description: Design, scaffold, retrofit, and craft distinctive, non-generic, high-taste public websites, local business sites, portfolios, landing pages, interactive utilities, and fullstack web apps before publishing with `oc-site`. Supports both greenfield creation (`oc-site scaffold new`) and lossless site retrofitting (`oc-site scaffold inspect|retrofit`), enforces BM25 industry routing (`design_recommend.py`), `site-kind` & 6 zero-question blueprints, `DESIGN.md`, local WebP asset pipeline (`optimize_images.py`), local CJK WOFF2 font subsetting (`oc-site font-subset`), Emil Kowalski micro-interactions, anti-AI-slop craft floor, and dual-viewport `oc-browser` visual QA. Use whenever creating, redesigning, or upgrading a website, landing page, or `oc-site` web app.
priority: 12
tags: [网站, 建站, 网页设计, 官网, 个人主页, 落地页, 作品集, 交互工具, 计算器, 网站改版, web design, landing page]
---

# Site Design Craft (`site-design-craft`) — 分级路由（微调快车道 vs 五步工艺闭环）

每当需要新建或改造网站、落地页、作品集或 `oc-site` Web 应用时，**先按场景走分级路由**，避免内部小工具与轻量微调陷入冗余流程：

## 0. 分级路由：Lite / 微调快车道 vs 完整五步工艺

- **Lite / 微调快车道**（满足任一即可直通，严禁强套重型仪式）：
  - **单页内部小工具 / 交互原型**（如计算器、格式化器、内部表单面板）；或
  - **既有站点轻量微调**（仅改文案、单色 Token、局部数据修复，且**无新增图片与字体**）。
  - **快车道动作**：**跳过** `DESIGN.md`、`design_recommend.py`、AI 生图 / `optimize_images.py`、`pyftsubset` 字体子集化（`oc-site font-subset`）与多轮双视口视觉打分（`site_visual_qa.py` 多轮自纠）；改完后仅运行 `<200ms` 离线门禁 `oc-site audit ./dist` + 定向单视口冒烟（确认无布局溢出/控制台报错），即执行 `oc-site publish` 发布。
- **完整五步工艺**（对外官网、着陆页、门店官网、作品集、全栈应用从 0 到 1 新建，或大布局重构 / 新增图片与字体）：
  按下方**双入口模式 + 五步工艺闭环**执行——做到普通人一句 15–35 字大白话即可直出设计师级成品，国内直连秒开、零破图、零 AI 模板味、改造已有站零破坏回归。

> 打包部署、SQLite、SSO、访客 AI、SSE、Realtime 与 Cron 能力见 `skill_view("site-publishing")`。以下脚本路径中 `$SDC` 默认为本技能目录（容器运行路径：`/run/oc/claude-config/skills/site-design-craft`）；`oc-site scaffold` 与 `oc-site font-subset` 已内置自动定位脚本并透传全部参数。

---

## 双入口模式：先判「新建」还是「改造」

### 入口 A：从 0 到 1 新建站点（Greenfield）
`design_recommend.py` → `oc-site scaffold new`（零安装秒编译 Vite 8 + React 19 + Tailwind CSS v4 黄金脚手架 + MIT 原语/区块；极简单页也可按需轻量静态）→ `DESIGN.md` → 真实生图/本地化压 WebP（`optimize_images.py`）→ `oc-site font-subset` 本地 WOFF2 中文字体子集化 → `oc-site audit` + `site_visual_qa.py` → `oc-site publish`。

```bash
# 1. BM25 行业路由锁定蓝图与色板  2. 零安装生成黄金工程（含 --fullstack / --font-subset）
python3 "$SDC/scripts/design_recommend.py" "<用户原话需求>" --json
oc-site scaffold new ./my-site --prompt "<用户原话需求>" --font-subset auto --json
# 全栈站追加 --fullstack；随后直接构建：cd ./my-site && ./node_modules/.bin/vite build
```

### 入口 B：改造 / 升级已有站点（Retrofit）
严格按 **查档 → 盘点 → 留基准 → 选策略改造 → 刷字体 → 对比复检 → 安全发布** 七动作执行，绝不覆盖原后端、状态锁或本地资产：
1. **线上站先查档再拉取**：先运行 `oc-site info <slug>` 核对 `sourceDir`、`hasServerApi`、`edgeRevision`；若本机已有真实源码目录直接在其上作业，无本地源码时再 `oc-site pull <slug> ./work-<slug>`。
2. **无损盘点保护资产**：`oc-site scaffold inspect <dir> --json` 识别站点类型（`vite-react`/`static-html`/`single-html`），锁定 `server/api.*`、`.oc-site-state.json`、本地图片、`/api/*` 路由、已有 `DESIGN.md`，并检出墙外字体/海外图床/死链。
3. **改造前留视觉基准图**：先跑 `python3 "$SDC/scripts/site_visual_qa.py" <dir> --slug <slug>-before`，用 `read_file` 留存改造前双视口截图与基线指标。
4. **按改动幅度二选一改造策略**（建议先 `--dry-run` 预览变更清单，详见 `references/golden-scaffold-and-retrofit.md`）：
   - **原地无损升级（`in-place`）**：适合已有 Vite 工程或结构尚可的静态站——自动在**站点根之外**创建备份目录 `.oc-retrofit-backup-*`，100% 保护 `server/api.*`、`.oc-site-state.json`、本地图片与已有组件，原地注入中文排印/微交互升级层、剥离墙外字体并生成本地 WOFF2 字体子集：
     ```bash
     oc-site scaffold retrofit <dir> --strategy in-place --strip-external-fonts --font-subset auto --json
     ```
   - **平滑迁入黄金脚手架（`migrate`）**：适合老旧简陋静态页需全面重构——在独立新目录生成黄金脚手架、无损复制原站图片与 `server/api.*`，并产出 `RETROFIT_PLAN.md` 记录原 `slug`/`edgeRevision`/`/api/*` 供精准承接：
     ```bash
     oc-site scaffold retrofit <dir> --strategy migrate --out ./<slug>-v2 --font-subset auto --json
     ```
5. **改文案后幂等刷字体**：每次调整中文文案后重跑 `oc-site font-subset build <dir> --inject --apply-selectors display --json`，自动按最新字表重裁 `.woff2`（重复运行绝不产生重复 `<link>`）。
6. **改造前后对比复检**：复跑 `oc-site audit` 与 `site_visual_qa.py`，用 `read_file` 对比改造前后截图，核验原 `/api/*` 与原图片零丢失、对比度与视觉显著提升。
7. **安全发布**：执行 `oc-site publish`（自动读取 `.oc-site-state.json` 乐观锁防并发覆盖；**默认不传 `--bind-origin`**，避免误覆写原绑定会话）。

---

## 五步建站工艺工作流（完整模式遵守；Lite 快车道按第 0 节豁免）

### Step 1：BM25 行业路由 → 锁定 `site-kind`、蓝图与差异化色板（`<100ms`）
收到需求后先运行 `design_recommend.py`（纯 stdlib，支持连续建站传 `--avoid-group <上次 diversity_group>` 防撞车），按 `references/domain-blueprints.md` 与 `references/archetypes.md` 锁定：
1. **生意分类 (`site-kind`)**：`place` / `service` / `product` / `portfolio` / `event` / `software` / `utility`（**实体门店/餐饮/民宿严禁暗黑科技风与粒子 Shader**）；
2. **6 类普通人零追问蓝图**：自动补齐必选信息架构与防翻车铁律（门店不胡编手机号、活动单源日期、作品集统一裁切+筛选+全屏 Lightbox、工具首屏直达本体+一键示例+边界防御）；
3. **差异化原型与色板**：全站严格单一主强调色（`<8%` 面积）、明暗表面 `≥3` 阶、全页 WCAG AA 对比度达标；
4. **唯一合法视觉载具**：实景摄影（门店/作品集/活动）vs 真实产品界面外壳（软件/SaaS）vs 首屏交互工作区（计算器/工具）。

### Step 2：黄金脚手架 / 无损改造初始化 + 项目级 `DESIGN.md` 契约
- 新建用 `oc-site scaffold new`（复用容器只读依赖池 + 本地可写浅层 `node_modules` + `.vite-cache`，约 1.5s 出包且自带 MIT 语义组件/区块），改造用 `oc-site scaffold inspect` → `retrofit`；
- 编码前必须在项目根目录落盘 `DESIGN.md`（55–90 行，见 `references/design-md-template.md`），锁定语义 Token（`--bg`/`--surface`/`--elevated`/`--fg`/`--muted`/`--faint`/`--accent`/`--on-accent`/`--border`）、字体栈与子集方案、本地图片槽位、非重复板块节奏与项目禁令。改造已有站时若已存在 `DESIGN.md` 则增量修订而非盲目覆写。

### Step 3：零外链真实视觉资产 + 本地 WOFF2 中文字体子集化
1. **真实视觉资产闭环（`references/visual-assets-pipeline.md`）**：三级获取（`mmx image generate` → `oc-muse image` → 构建期拉取 CC0/CC-BY 开放许可摄影图并在页脚留 1 行署名），随后强制 Pillow 压 WebP 落盘至 `public/images/`（或 `./images/`）：
   ```bash
   python3 "$SDC/scripts/optimize_images.py" ./raw-images --output ./public/images --manifest ./public/images/manifest.json --json --strict
   ```
   硬预算：Hero `≤250KB`、Gallery `≤220KB`、卡片 `≤120KB`、缩略图 `≤60KB`。**严禁部署产物直连 `images.unsplash.com`、`images.pexels.com`、`upload.wikimedia.org`、`image.pollinations.ai`**；严禁用纯色块/emoji/涂鸦 SVG 充当真实照片。
2. **本地 WOFF2 中文字体子集化（`references/cn-fonts-and-stitch.md`）**：
   ```bash
   oc-site font-subset list --json
   oc-site font-subset build <dir> --preset auto --weights regular,bold --inject --apply-selectors display --json
   ```
   自动扫描页面实际出现的去重汉字裁剪为轻量 `.woff2`（单文件推荐 `≤350KB`，`>512KB` 告警、`>2MB` 报错，严禁直接打包 `.ttc`），按 SIL OFL 1.1 重命名非保留字体名、自动写出 `LICENSE-FONTS.txt` 与带 `font-display: swap` 的 `fonts.css`，支持改文案后幂等重跑。

### Step 4：中文排印标尺 + 微交互物理手感 + 反 AI 味与防千站一面
1. **国内零白屏字体与中文排印**：**严禁外链 `fonts.googleapis.com` / `fonts.gstatic.com` / `use.typekit.net`**，**严禁 `font-synthesis-weight: none`**；西文数字放 fallback 最前，汉字落本地子集 + 全平台中文栈；正文 `16–18px`、长文 `max-width: 36em`、行高 `1.65–1.85`、`line-break: strict`、`text-wrap: balance`、数值 `tabular-nums`，不对中文设机械 `italic` 或过负字距。
2. **微交互物理手感（`references/anti-slop-checklist.md`）**：高频零动画、低频 `<300ms`、统一强 `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`（禁 `ease-in`）；主按钮 `:active { transform: scale(0.97); }`；**严禁 `transition: all`**；悬停放 `@media (hover: hover) and (pointer: fine)`；尊重 `prefers-reduced-motion`；主题化 `::selection` 与 `:focus-visible`。
3. **三代反 AI 味 & 防“千站一面 shadcn 味”**：禁第一代（紫蓝霓虹、大模糊光球、渐变大字）、第二代（枕头 Bento 墙、塑料按钮、卡片套卡片、幽灵卡双叠阴影）、第三代（无脑暖奶油+陶土红、emoji 当图标、`01/02/03` 编号卡、首屏后退化为连续三栏纯字卡）；脚手架原语只提供结构，**颜色/圆角/留白/字体气质必须严格绑定当前 `DESIGN.md` 语义 Token**；零 `href="#"` 死链、零孤立按钮、所有表单带校验与真实 DOM 回执。

### Step 5：离线门禁预检 + 双视口真视觉审阅（≤2 轮自纠）→ `oc-site publish`
1. **`<200ms` 离线静态预检**：`oc-site audit ./dist`（全栈附 `--api ./server/api.ts`，严格模式加 `--strict`）——拦截打包超限、墙外字体、海外图床、`.ttc` 原始合集、超大本地字体、缺 `font-display: swap`、本地字体断链、密钥/`localhost` 泄漏、死链与占位文案。
2. **双视口 + 长图真视觉 QA**：
   ```bash
   python3 "$SDC/scripts/site_visual_qa.py" ./dist --slug <slug>
   # 全栈站加 --api ./server/api.ts；已启本地预览传 --url http://127.0.0.1:8787
   ```
   非破坏性使用 `oc-browser`（保护已有标签页，严禁全局 `oc-browser close`），核查桌面 `1440×900`、整页/中下屏、移动 `390×844` 溢出、破图、死链、表单/交互冒烟、全页 WCAG AA 对比度与控制台零报错。
3. **`read_file` 亲眼审图 + 有界自纠（最多 2 轮）**：用 `read_file` 打开桌面首屏、长图/中下屏与移动 `390×844` 截图，按 `references/qa-rubric.md`（硬门槛 `40/40` 且总分 `≥ 85/100`，改造站额外核查零破坏回归项）评审；不达标定点修复并复跑（上限 2 轮）；降级 `static_fallback` 时如实披露。
4. **交接发布**：通过后按 `skill_view("site-publishing")` 执行 `oc-site publish`，交付附上真实线上链接、设计/改造要点与实测指标。

---

## Google Stitch 零硬绑桥接原则

- 本技能**不依赖、不硬绑 Google Stitch** MCP（国内直连不可用且无需额外账号鉴权）；仅当用户主动上传 Stitch 导出图或参考时遵循「借法不借码」（详见 `references/cn-fonts-and-stitch.md`），全部按本项目 `DESIGN.md` 与国内零外链字体栈重写。

---

## 参考资料、数据与脚本索引（按需加载）

- `scripts/design_recommend.py` — `<100ms` 纯 stdlib 中英双语 BM25 行业设计推荐器（读取 `references/industries.json`、`blueprints.json`、`cn-font-presets.json`、`palettes.csv`）
- `scripts/scaffold_site.py` — 黄金建站脚手架与改造已有站点引擎（`new` / `inspect` / `retrofit`，由 `oc-site scaffold` 自动转发）
- `scripts/_scaffold_blocks.py` — 黄金脚手架 MIT 语义原语、业务区块与原地改造升级 CSS 模板模块
- `scripts/subset_cn_font.py` — 本地 WOFF2 中文字体子集化与幂等注入脚本（`list` / `build`，SIL OFL 1.1 合规，由 `oc-site font-subset` 自动转发）
- `scripts/optimize_images.py` — Pillow 自动缩放、居中裁切、WebP 压图与体积预算校验脚本
- `scripts/site_visual_qa.py` — 发布前自动化双视口 + 长图真视觉 QA 脚本（含 `_qa_dom_probes.py` / `_qa_playwright_runners.py`）
- `references/golden-scaffold-and-retrofit.md` — 零安装黄金脚手架架构、`inspect`/`in-place`/`migrate` 双策略改站实操与防“千站一面 shadcn 味”门禁
- `references/domain-blueprints.md` — `site-kind` 生意分类、9 条版式铁律与 6 类普通人零追问蓝图
- `references/visual-assets-pipeline.md` — 生图/开放许可本地化通道、WebP 压图预算与零海外图床铁律
- `references/archetypes.md` — 6 套非同质化审美原型、多色变体与防撞车指南
- `references/design-md-template.md` — 项目级 `DESIGN.md` 契约模板
- `references/cn-fonts-and-stitch.md` — 国内零白屏字体栈、本地 WOFF2 子集化实操、SIL OFL 合规与 Stitch 零硬绑桥接
- `references/anti-slop-checklist.md` — 三代反 AI 味红线、Emil 微交互频率表与 `oc-browser` 自检协议
- `references/qa-rubric.md` — 100 分制视觉与工程质量评测标准（40 分硬门槛 + 本地字体预算 + 改站零破坏回归 + 60 分审美）
- `evals/evals.json` — 8 类建站评测基准（原 3 个专业长题 + 5 个普通人一句话盲测集）
