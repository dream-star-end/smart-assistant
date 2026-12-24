# OpenClaude V5（从简 AI / Clarvy）视觉工艺与双代反 AI 味宪章（DESIGN.md）

> **定位与协同**：本文是 OpenClaude V5 单主干（`feat/v5-aurora-rewrite`，覆盖个人版 `dogfood` 与商业版 `prod` 共享前端）的**视觉工艺北极星与反 AI 味宪章**，聚焦「表面材质、层次对比、圆角几何、中英字重、克制动效与去塑料感红线」。
> - 信息架构、组件交互行为与 6 层门禁运行命令见 `docs/UI_DESIGN_SYSTEM.md`；
> - 前端包级日常纪律见 `packages/web-react/AGENTS.md`；
> - `dogfood`（个人版）快发流程见 `docs/V5_SELFHOST_PLAYBOOK.md`，`prod`（商业版）发布流程见 `docs/V5_DEV_PLAYBOOK.md`。

---

## 1. 视觉北极星：中性极简灰白与深石墨的安静工程台

OpenClaude V5（从简 AI / Clarvy）不是「炫技 AI Demo」，而是科研与工程高频重度使用的 **Personal Agent OS**。全站视觉气质遵循 **Editorial Tactile Craftsmanship（编辑级克制工艺）** 与现行**中性极简灰白 / 深石墨 + 克制蓝强调色**基线：

1. **克制优先于装饰**：能靠留白、字重与 1px 发丝线拉开的层次，绝不堆叠光晕、大渐变或双层套盒。
2. **层级优先于边框**：优先用 4 阶表面明度与 3 阶文字灰度建立扫读秩序，不靠厚重阴影和彩色外框硬切空间。
3. **安静承载复杂**：工作台在高密度思考、工具调用、多智能体协作与右侧 Workbench 并行时，Chrome 壳层必须退居幕后，让代码、文档与回答成为绝对主角。
4. **品牌克制**：克制蓝主强调色（浅色 `--accent: #0b66c3` / 深色 `--accent: #66b0ff`）全屏面积严格 `<5%`，仅用于当前焦点、主操作与状态因果反馈；品牌钴蓝标识色（`--color-brand: #2c84ec`，搭配 `BrandMark`「曜石澄蓝」`--brand-*` 令牌）仅限 `BrandMark` 与品牌标识场景。

---

## 2. 四阶表面与三阶文字灰度契约（浅 / 暗双态）

所有颜色均以 `packages/web-react/src/styles.css` 为唯一色板权威源（SSoT），禁止组件内私设硬编码 `#hex` / `rgba()` 或 Tailwind 调色板类，**严禁擅自将色板改回旧版偏暖米黄底或棕橙强调色系**。

### 2.1 浅色主题（`:root` · 中性极简灰白画布）

| 语义层 | Token | 色值 | 工艺职责 |
|---|---|---|---|
| 侧栏锚定面 | `--sidebar` | `#f0f0f0` | 中性浅灰导航区（选中态 `--sidebar-active: #e6e6e4`），与主画布自然分层 |
| 主画布 | `--bg` | `#f8f8f7` | 长时间阅读不刺眼的中性极简灰白底 |
| 卡片 / 输入坞 | `--surface` | `#ffffff` | 承载可交互内容块与输入容器（气泡 `--bubble: #ffffff`，代码底 `--code: #f4f4f2`） |
| 弹层 / 浮窗 | `--elevated` | `#ffffff` | 搭配克制边界与柔影呈现层级 |
| 一级文字 | `--fg` | `#1a1a1a` | 主正文、标题、高优操作（主按钮填充 `--primary: #1a1a1a` / `--primary-fg: #ffffff`） |
| 二级文字 | `--muted` | `#3d3d3c` | 摘要、次级标签、说明正文（与 `--fg` 拉开清晰灰阶） |
| 三级文字 | `--faint` | `#595957` | 时间戳、占位提示、元信息（与 `--muted` 保持清晰阶差且严格 ≥ 4.5:1 AA） |
| 主强调色 | `--accent` | `#0b66c3` | 克制蓝（加深态 `--accent-strong: #0853a1`，前景 `--accent-fg: #ffffff`），仅用于核心主操作与活跃焦点 |
| 品牌标识色 | `--color-brand` | `#2c84ec` | 钴蓝品牌色（前景 `--color-brand-fg: #f7f8fa`），配合 `BrandMark` 曜石澄蓝徽标 |

### 2.2 深色主题（`.dark` · 四阶深石墨）

深色模式禁止「所有面挤在 `#141416–#1b1b1f` 糊成一团」，强制四阶深石墨单调递进（`sidebar < bg < surface < elevated`）：

| 语义层 | Token | 色值 | 工艺职责 |
|---|---|---|---|
| 侧栏锚定面 | `--sidebar` | `#111112` | 最深石墨边界（选中态 `--sidebar-active: #ffffff14`），稳住倒 L 壳层 |
| 主画布 | `--bg` | `#161618` | 安静阅读底色，不发灰不死黑（代码底 `--code: #121214`） |
| 卡片 / 面板面 | `--surface` | `#1e1e21` | 与画布明确分离，搭配 1px 半透明发丝线（用户气泡 `--bubble: #242428`） |
| 浮层 / Tooltip | `--elevated` | `#28282c` | 菜单、弹层与深色 Tooltip 底色（**严禁暗色 Tooltip 跳白反色**） |
| 一级文字 | `--fg` | `#f5f5f4` | 清透近白主文字，柔和不刺眼（主填充 `--primary: #f5f5f4` / `--primary-fg: #111112`） |
| 二级文字 | `--muted` | `#c6c6c4` | 次级信息（与 `--fg` 拉开清晰层级） |
| 三级文字 | `--faint` | `#929290` | 元信息与辅助标签（在 `#28282c` 浮层上仍严格 ≥ 4.5:1 AA） |
| 主强调色 | `--accent` | `#66b0ff` | 克制澄蓝（加深态 `--accent-strong: #84c1ff`）+ 深石墨前景 `--accent-fg: #111112` |

---

## 3. 几何克制：圆角阶梯、哑光质感与 Tooltip 规范

### 3.1 收紧圆角阶梯（告别 2× 膨胀塑料圆角）

全站禁用臃肿的 `22px–28px` 枕头式大圆角，采用紧凑、利落的工程软件圆角比例：

| Token | 尺寸 | 适用控件 |
|---|---:|---|
| `--radius-xs` | `4px` | 快捷键键帽 `.oc-kbd`、行内代码微徽章 |
| `--radius-sm` | `6px` | 图标徽章、小标签、侧栏行项、紧凑按钮 |
| `--radius-md` | `8px` | 标准按钮、表单输入框、Tooltip、菜单项 |
| `--radius-lg` | `12px` | 代码块外壳、正文卡片、标准面板、表格容器 |
| `--radius-xl` | `14px` | 模态对话框、大型功能卡片、抽屉内容区 |
| `--radius-2xl` | `16px` | 顶层容器壳、主对话大卡 |
| `--radius-xl2` | `20px` | 悬浮输入坞（Composer Dock） |
| `--radius-full` | `999px` | 仅限头像、状态点、发送圆钮与胶囊开关 |

### 3.2 哑光触感原语（移除塑料高光渐变）

- **按钮（`.oc-btn-*-craft`）**：采用纯色哑光基底 + 1px 清晰边界 + 极克制底部接触影；悬停通过轻量色值过渡与边界加深反馈，**禁止** 2010 年代感 `linear-gradient(180deg, rgba(255,255,255,0.2)..., ...)` 高光塑料斜面。
- **卡片与弹层（`.oc-surface-card` / `.oc-surface-popover`）**：浅色依靠极淡中性灰发丝线与柔影，深色依靠 4 阶深石墨底色差 + 顶部 `1px` 微弱内高光边（`rgba(255,255,255,0.05)`）。
- **Tooltip（`.oc-tooltip-card` + `.oc-tooltip-arrow`）**：
  - 浅色态使用深墨反白底（`--primary` / `--primary-fg`），哑光无渐变；
  - 深色态使用抬升深石墨底（`--elevated` / `--fg`）+ `1px` `--border-strong` 描边，**彻底禁止**暗色下跳出刺眼纯白气泡。

---

## 4. 排版与中文字重精度

- **字体栈**：`Inter Variable`（拉丁数字与界面几何精度）+ 6 级中文系统黑体栈（`PingFang SC` → `Microsoft YaHei` → `HarmonyOS Sans SC` → `MiSans` → `Noto Sans SC` → `Source Han Sans SC`）。严禁在主应用或 `oc-site` 站内引入墙外 `fonts.googleapis.com` / `fonts.gstatic.com` 外链。
- **中文字重铁律**：
  - **严禁在 `body` 或全局设置 `font-synthesis-weight: none`**（会导致 Windows / Linux / Android 下的中文 `semibold`/`bold` 塌陷成 400 正文、整页发虚）。
  - 标题与强调优先采用离散标准字重 `500` / `600`（取代仅可变英文字体支持的 `550` / `650`），确保中英混排光学字重统一。
- **阅读流独立模块**：Markdown / 表格 / 引用 / KaTeX / 博客排版统一收口至 `packages/web-react/src/styles/prose.css`（纯语义 Token、零硬编码裸色、零新增豁免），与主界面 Chrome Token 解耦维护。

---

## 5. 双代反 AI 味硬红线（Anti-Slop Contract）

### 5.1 第一代 AI 味（明确禁止）

- 欢迎页 / 加载页背景发光模糊光球（`.oc-home-glow`）与漫反射赛博霓虹渐变；
- 欢迎页标题的 `background-clip: text` 彩色渐变字（`.oc-home-title` 须为纯净实体 `--fg`）；
- 静态组件无因果漂浮动画（`.oc-float-gentle`）；
- 输入框聚焦时持续呼吸闪烁的光圈（`oc-dock-breathe` —— 聚焦态应为稳定清晰的描边与静默外环，绝不在用户打字时反复脉动干扰注意力）；
- 彩虹色多色图标卡堆砌。

### 5.2 第二代 AI 味（明确禁止）

- 无处不在的 `22px–28px` 膨胀圆角与 Bento 格子模板化布局；
- 按钮/进度条/键帽上的塑料高光渐变与厚重悬浮阴影；
- 非运行态控件滥用呼吸光晕（`.oc-breathe-aura` 仅保留静态清晰描边或仅限唯一活跃运行点）；
- 过程流（思考 / 工具 / 蜂群）多层卡片套卡片（后续 Wave A3 统一收敛为单脊线安静时间线）；
- IUI 交付卡片自造与主工作台脱节的私有配色或字体系统；
- 暗色模式下跳白的反色 Tooltip 或死黑糊成一片的卡片层级。

### 5.3 动效纪律

- 只保留**状态因果动效**（弹层进出、按压回弹、运行态单点/单流光提示），时长控制在 `120ms–200ms`，采用 Material 3 缓动曲线；
- 同一回合最多 `1` 处流光（`.oc-live-status-shine`）；
- 全部动效均须有 `prefers-reduced-motion: reduce` 降级保护。

---

## 6. 外部视觉工具边界（Stitch 等）

- **借「法」不借「码」**：吸收行业优秀 `DESIGN.md` 契约与反 AI 味清单用于指导 V5 工程实施；**严禁**将 Stitch 等外部 AI 设计工具生成的 HTML/JSX/Tailwind 源码直接导入 V5 复杂状态工作台（会破坏 Radix Portal、单 Writer 滚动、Owner 围栏与 Token 门禁）。
- 如需对全新营销面或独立布局做早期构图探索，仅可作为只读视觉比例参考，落地代码必须严格按本宪章与 `packages/web-react/src/styles.css` 原语手写。

---

## 7. 演进路线（Track A 分波）

- **Wave A0（已完成，`OCV5-959`）**：建立本宪章并对齐 `docs/UI_DESIGN_SYSTEM.md`。
- **Wave A1（已完成，`OCV5-959` / `OCV5-987`）**：全局圆角收紧、浅/暗 3 阶文字与 4 阶深石墨表面升级、中性极简灰白/深石墨 + 克制蓝强调色基线落定、哑光按钮脱油、暗色 Tooltip 跳白修复、中文字重修复、去输入聚焦呼吸光圈与欢迎光球/渐变字、拆出 `src/styles/prose.css` 并补齐 `designTokens.test.ts` 机械回归断言。
- **Wave A2（已完成，`OCV5-967`，配合 `OCV5-958`）**：壳层减法与欢迎页/启动页重塑（清零 `.oc-home-glow`/`oc-float-gentle`/`oc-shimmer-sheen`/彩虹模板起步卡，顶栏/侧栏/输入坞去多余投影、双层描边与内部分割线，品牌与头像去塑料高光）。
- **Wave A3（已完成，`OCV5-967`）**：对话阅读流气泡与卡片圆角收紧、代码块顶栏去套盒、过程流展开工具步收敛为单脊线凹槽、右栏 Workbench 降噪，以及 `iui.css` 与 `phaseTimeline.css` 脱油和离散字重统一。
- **Wave A4**：L1 静态反 Slop 锁零门禁 + L4 像素基线 + L6 真实 VLM 审美评委闭环。
