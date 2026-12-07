# P1 黄金建站脚手架与已有站点双模式改造指南

本文档定义 `scripts/scaffold_site.py` 的完整使用规范，覆盖 **从 0 到 1 零安装秒构建新建站点** 与 **已有站点无损改造（`inspect` + `in-place` / `migrate`）** 双模式，并设定防“千站一面 shadcn 味”的硬性质量门禁。

---

## 1. 零安装秒构建架构（Vite 8 + React 19 + Tailwind CSS v4）

OpenClaude 容器在 `/opt/openclaude/node_modules`（只读挂载）预装了完整的现代前端构建栈：`vite 8`、`@vitejs/plugin-react 6`、`react 19`、`tailwindcss 4`、`@tailwindcss/vite 4`、`lucide-react`、`clsx`、`tailwind-merge`、`class-variance-authority`、`@radix-ui/*`、`typescript 5`。

### 为什么绝不能把 `./node_modules` 整体软链到共享池？
- 共享池处于只读挂载，Vite 启动/构建时会向 `./node_modules/.vite-temp` 写入临时模块，若整个 `./node_modules` 指向只读目录会立刻触发 `EROFS` / `ENOENT` 失败。
- **正确做法**（已内置于 `scaffold_site.py`）：
  1. 按优先级探测共享依赖池：`OC_SITE_GOLDEN_NODE_MODULES` → `/opt/oc-site-templates/golden-react-tw4/node_modules` → `/opt/openclaude/node_modules`。
  2. 在项目根目录创建**本地可写目录 `./node_modules/`**，把共享池内除 `.vite` / `.vite-temp` / `.cache` 外的每个顶层包、`@scope` 目录与 `.bin` 逐项 symlink 进来。
  3. 配套生成纯 ESM 的 `vite.config.mjs`（含 `base: './'`、`cacheDir: '.vite-cache'`、`plugins: [react(), tailwindcss()]`）。
  4. 实测 `./node_modules/.bin/vite build` 无需联网 `npm install`，约 **1.5 秒**即可产出精简 `dist/` 并直接通过 `oc-site audit`（0 error / 0 warn）。

---

## 2. 模式 A：从 0 到 1 新建黄金站点（`new`）

```bash
python3 scripts/scaffold_site.py new ./my-cafe \
  --prompt "给我开的社区手冲咖啡馆「巷口慢焙」做个官网，能看招牌豆子和预约手冲体验" \
  --fullstack \
  --font-subset auto \
  --json
```

### 参数说明
| 参数 | 说明 |
|---|---|
| `--prompt <text>` | 一句话中文/英文需求；自动调用同目录 `design_recommend.py` 推导蓝图、审美原型、WCAG AA 语义色板与行业避雷清单 |
| `--blueprint` | `cafe` / `portfolio` / `landing` / `event` / `personal` / `utility`（可覆盖推荐值） |
| `--archetype` | `editorial` / `swiss` / `obsidian` / `monograph` / `tactile` / `botanical`（可覆盖推荐值） |
| `--title <text>` | 显式站点标题（未传时自动抽取 `「...」` / `《...》` 或使用蓝图默认名） |
| `--fullstack` | 自动生成符合 `oc-site` 规范的 `server/api.ts`（内置 `ctx.db` SQLite 建表 + `GET /api/health` + `GET/POST /api/submissions`） |
| `--font-subset` | `auto` / `serif-sc` / `sans-sc` / `none`；非 `none` 时自动调用同目录 `subset_cn_font.py` 生成 `public/fonts/*.woff2` 并幂等注入 `index.html` |
| `--no-link-deps` | 跳过本地浅层 `node_modules` 挂载（适合外部手动 `npm install` 环境） |
| `--force` | 允许向已有非空目录写入 |

### 开箱即用的 MIT 原语与交互区块
- **设计契约与配置**：`DESIGN.md`、`package.json`（含 `dev`/`build`/`preview`/`font:subset`）、`vite.config.mjs`、`tsconfig.json`、`index.html`（`lang="zh-CN"` + viewport + 零外链字体）、`src/index.css`、`src/lib/utils.ts`（`cn()`）。
- **MIT UI 原语 (`src/components/ui/`)**：`Button.tsx`（`.oc-press` 按压反馈、`min-h-[44px]`）、`Card.tsx`、`Badge.tsx`、`Input.tsx`（强制 `text-base` 16px 防 iOS 缩放）、`Modal.tsx`（无障碍 `role="dialog"` + `Esc`/遮罩关闭）。
- **可复用业务区块 (`src/components/blocks/`)**：
  - `SiteHeader.tsx`：粘性导航栏 + 真实可切换移动端汉堡抽屉菜单（支持 `Esc` 与点击收起）
  - `HeroSection.tsx`：双栏/单栏自适应首屏框架（含硬事实条与双行动按钮）
  - `LightboxGallery.tsx`：分类筛选 + 统一画幅裁切 + 全屏 Lightbox 大图查看器（键盘 `Esc` / `←` / `→`）
  - `ActionForm.tsx`：字段校验 + 真实 DOM 回执凭证 + 可选 `POST /api/submissions` 持久化
  - `Reveal.tsx`：克制原生 `IntersectionObserver` 入场（自动遵循 `prefers-reduced-motion`）
  - `SiteFooter.tsx`：诚实待补充元信息位，零编造手机号/假邮箱

---

## 3. 模式 B：改造已有站点（`inspect` + `retrofit` 双策略）

改造已有站点（包括通过 `oc-site pull <slug>` 拉回的线上旧站）**严禁推倒重来或误删后端与发布状态**。必须严格按「先盘点 → 选策略 → 外部备份 → 改造验证」四步执行。

### 第一步：无损盘点（`inspect`）
```bash
python3 scripts/scaffold_site.py inspect ./existing-site --json
```
自动识别并输出：
- **站点形态 `kind`**：`vite-react` / `static-html` / `single-html`
- **受保护资产 `protectedAssets`**：`server/api.{ts,mjs,js}`、`api/index.{ts,mjs,js}`、`.oc-site-state.json`（解析 `slug` / `siteId` / `edgeRevision` / `contentSha256`）、已有 `DESIGN.md`、全部本地图片清单
- **后端契约**：前端 HTML/JS 中引用的全部 `/api/*` 路径
- **风险诊断**：墙外字体外链（Google Fonts / Typekit）、海外图床直连（Unsplash / Pexels / Wikimedia / Pollinations）、运行时 `cdn.tailwindcss.com`、`font-synthesis-weight: none`、`href="#"` 死链
- **推荐策略 `recommendedStrategy`**：已有 Vite 工程与结构清晰的静态站默认推荐 `in-place`；极简旧单页 HTML 或依赖运行时 Tailwind CDN 且需组件化重构时提示 `migrate`。

### 第二步：策略 1 — `in-place` 原地无损升级（默认首选）
适合：已有线上业务、不想推翻原 DOM 结构、希望快速清除墙外字体/注入中文排印与 Emil 微交互/挂载本地 WOFF2 子集字体的站点。

```bash
# 先 dry-run 预演
python3 scripts/scaffold_site.py retrofit ./existing-site \
  --strategy in-place \
  --strip-external-fonts \
  --font-subset auto \
  --dry-run --json

# 确认计划后正式执行
python3 scripts/scaffold_site.py retrofit ./existing-site \
  --strategy in-place \
  --strip-external-fonts \
  --font-subset auto \
  --json
```

**原地升级铁律**：
1. **外部备份隔离**：所有将被修改的原文件在改动前，强制备份至**站点根目录之外**的同级目录 `<parent>/.oc-retrofit-backup-<dir>-<timestamp>/`（绝不写进站点目录内，彻底杜绝 `oc-site publish` 把备份文件误打上线）。
2. **零破坏保护**：永不修改或删除 `server/api.*`、`api/index.*`、`.oc-site-state.json`、本地图片；已有 `DESIGN.md` 自动跳过保护并记入 `skippedExisting`。
3. **对 `static-html` / `single-html`**：
   - 写出 `styles/oc-craft-upgrade.css`（语义变量 + 中文排印标尺 + 移动端防水平溢出 + 按钮按压感与焦点环 + `prefers-reduced-motion`）。
   - 在 `index.html` 幂等注入 `<!-- oc-craft-upgrade:start -->...<!-- oc-craft-upgrade:end -->`（重复执行仅保留 1 块；缺失 `viewport` 时自动补全）。
   - 开启 `--strip-external-fonts` 时安全移除所有指向 `fonts.googleapis.com` / `fonts.gstatic.com` / `use.typekit.net` 的 `<link>` 与 CSS `@import`，并逐条记入 `strippedExternalFonts`。
4. **对 `vite-react`**：**只增不覆**——仅补齐尚不存在的 `src/styles/oc-craft-tokens.css`、`src/lib/utils.ts`、`src/components/ui/*`，所有已存在文件 100% 跳过并列入 `skippedExisting`；若缺 `node_modules` 自动挂载浅层可写共享池。
5. **本地字体子集化**：当 `--font-subset` 非 `none` 时自动调用 `subset_cn_font.py build <dir> --preset ... --inject --apply-selectors display --json`。

### 第三步：策略 2 — `migrate` 平滑迁移至黄金脚手架
适合：老旧极简 HTML、强依赖 `cdn.tailwindcss.com` 或需要彻底升级为现代交互组件架构的站点。

```bash
python3 scripts/scaffold_site.py retrofit ./legacy-site \
  --strategy migrate \
  --out ./legacy-site-v2 \
  --prompt "升级我的老咖啡馆官网，保留预约后端和全部门店实拍图" \
  --font-subset auto \
  --json
```

**平滑迁移保障**：
1. 强制校验 `--out <new_dir>` 与源站点不相同且互不为父子目录，源站点零改动。
2. 在 `<new_dir>` 生成完整黄金 Vite 8 + React 19 + Tailwind CSS v4 工程。
3. **资产零丢失**：无损复制源站全部本地图片到 `<new_dir>/public/images/`，无损原样复制源站 `server/api.*`（如有）到 `<new_dir>/server/`。
4. **版本锁交接**：自动生成 `<new_dir>/RETROFIT_PLAN.md`，完整记录原站 `<title>`、`<h1>`、导航链接、正文摘要、图片映射、`/api/*` 路由表，以及原 `.oc-site-state.json` 的 `slug` / `siteId` / `edgeRevision` / `contentSha256` 与精确发布命令，确保 `oc-site publish ./dist --slug <原slug>` 不断裂版本锁。

---

## 4. 防“千站一面 shadcn 味”硬门禁

使用黄金脚手架是为了省去机械搭环境的时间，**不是**把所有网站做成同一张黑白圆角表单模板。每个交付站点必须同时满足以下 6 条门禁：

1. **禁止默认模板味直出**：所有 UI 原语的颜色、圆角、字体栈必须 100% 绑定 `src/index.css` 的语义变量（`--bg`/`--surface`/`--elevated`/`--fg`/`--muted`/`--faint`/`--accent`/`--on-accent`/`--border`/`--radius`）；新建前必须经 `design_recommend.py` 按真实行业路由差异化色板，严禁不看题材一律套暖奶油+陶土红或默认黑白灰卡片。
2. **禁止占位内容直接上线**：脚手架中的默认文案、豆单/作品标题、待补充门牌提示仅为可运行基线；正式交付前必须替换为用户真实业务内容与本地 WebP 实拍图（放于 `public/images/`，单图压缩达标）。
3. **禁止破坏排印与性能红线**：
   - 严禁 `fonts.googleapis.com` / `fonts.gstatic.com` / `use.typekit.net`
   - 严禁 `font-synthesis-weight: none`
   - 严禁 `transition: all` 或 Tailwind `transition-all`（只过渡具体 GPU 属性如 `transform`、`opacity`、`background-color`、`border-color`）
   - 严禁 `import * as Icons from 'lucide-react'`（必须具名按需导入）
   - 严禁 `blur(60px+)` 霓虹光球、`background-clip: text` 渐变大字、无意义 `01/02/03` 装饰编号卡
4. **禁止死链与假联系方式**：全站零 `href="#"`、零 `javascript:void(0)`、零 `13800138000` / `555-01xx` / `*@example.com` / `Lorem ipsum`。
5. **移动端与交互零妥协**：所有输入框保持 `≥16px`（`text-base`）防 iOS 缩放，按钮触控热区 `≥44px`，汉堡菜单、筛选条、Lightbox、表单校验必须真实可交互且在 `390×844` 视口零水平溢出。
6. **发布前双验收**：构建后必跑 `oc-site audit ./dist`（0 error）与 `site_visual_qa.py` 真浏览器桌面+移动截图审阅，确认中文字体、对比度与版式无误后再发布。
