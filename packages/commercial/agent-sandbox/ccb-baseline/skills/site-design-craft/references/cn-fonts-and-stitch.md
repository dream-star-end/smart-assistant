# 国内零墙外白屏字体规范、中文排印标尺 & Google Stitch 零硬绑桥接

> 保留 OpenClaude 国内零 Google Fonts 外链铁律，并融合 `huashu-design/references/typography.md` 中文排印推理标尺，让中文站点兼具「国内秒开零白屏」与「出版级排印呼吸感」。

---

## 1. 国内零墙外白屏字体铁律

`oc-site` 发布的公网站点（`*.congjianai.com`）主要面向国内与跨境访客，**严禁在任何 HTML/CSS 中引用 `fonts.googleapis.com`、`fonts.gstatic.com` 或 `use.typekit.net`**（国内直连超时或丢包会导致首屏白屏或布局跳动）。

### 方案 A（默认首选 · 0 KB 零网络延迟、西文在前的全平台中文栈）

**fallback 链顺序即设计**：中文字体自带的拉丁字母和数字往往呆板，因此**必须把西文字体放在前面**，让英文与数字优先由西文字体承接，汉字自然穿透到全平台中文字体：

```css
:root {
  /* 现代界面与正文无衬线（西文在前 → 苹果/微软/鸿蒙/小米/思源全平台中文兜底） */
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB",
    "HarmonyOS Sans SC", "MiSans", "Microsoft YaHei", "Noto Sans SC", "Source Han Sans SC",
    system-ui, sans-serif;

  /* 编辑 / 杂志 / 画册 / 门店展示衬线（拉丁衬线在前 → 宋/明体兜底） */
  --font-serif: Georgia, "Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC",
    "SimSun", serif;

  /* 代码 / 终端 / 财务指标 / 摄影 EXIF 坐标等宽 */
  --font-mono: "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
}
```

### 方案 B（需要个性展示字体时 · 本地静态打包或精准子集化）
- **拉丁展示字体**：可通过 npm 安装 `@fontsource/*` / `@fontsource-variable/*` 随 Vite 打入 `dist/assets/*.woff2`（本站同源分发，零外链）。
- **精品开源可商用中文字体**（如 `霞鹜文楷 LxgwWenKai` OFL、`得意黑 Smiley Sans` OFL）：全量字体高达 5–15 MB，**严禁整包塞进 `dist/`**（会拖慢首屏并逼近 `25 MiB` 上限）；仅在环境已安装 `fonttools (pyftsubset)` 时按页面实际用到的标题字符抽取 `50–200 KB` `.woff2` 落盘 `public/fonts/` 并加 `font-display: swap`。

---

## 2. 中文排印精确标尺（吸收 `huashu-design`）

汉字是无空格的致密方块字，直接套用英文 CSS 规则会导致发挤、糊成一片或回行迷路。以下标尺在所有中文站默认生效：

| 排印维度 | 推荐标尺 | 原因与工程写法 |
|---|---|---|
| **正文字号** | **`16px–18px`**（长文/长辈工具优选 `17px–18px`） | 汉字笔画密度远高于拉丁字母，14px 以下长段极易发糊；移动端输入框恒 `≥16px` 防 iOS 自动缩放 |
| **正文行长（最关键）** | **28–34 汉字（`max-width: 36em`）** | 行太长时眼球回行极易串行；用 `em` 随字号自适应缩放，比盲目铺满 `1200px` 提升一个档次可读性 |
| **行高联动行长** | 标题 `1.25–1.35` ｜ 短行正文 `1.65–1.7` ｜ 长文 `1.75–1.85` | 中文比英文全线高 `0.2` 左右；大标题微紧、正文舒展 |
| **字号音阶（层级 ≤5 档）** | `1.25` 大三度（常规）或 `1.333` 纯四度（编辑/画册） | `h1: clamp(2rem, 1.3rem + 3vw, 3.75rem)`，拒绝整页出现 7–8 种零碎字号 |
| **中文 `letter-spacing`** | 正文 `0 ~ 0.03em` ｜ 标题 `0` ｜ 巨字 `>56px` 最多 `-0.02em` | **严禁套英文 `-0.05em` 负字距**导致汉字笔画相撞；仅全大写拉丁小标签可加 `0.08–0.12em` |
| **中文无斜体原则** | 绝不对中文设 `font-style: italic` | 浏览器机械倾斜汉字（faux italic）极丑；中文强调改用字重 `600/700`、直角引号「」或柔和底色高亮 |
| **字重保真红线（与 `oc-site audit` 对齐）** | **严禁 `font-synthesis-weight: none`** | 系统中文黑体往往只有 Regular/Semibold，禁合成字重会让加粗标题发虚塌陷！可用 `font-synthesis-style: none` 防斜体变形，但**绝不禁用字重合成** |
| **断行与数字对齐** | `line-break: strict` + `text-wrap: balance`（标题）+ `tabular-nums`（数字） | 避头尾防句号/逗号落行首；标题均衡防孤字行；价格、票数、金额、EXIF 与表格列强制等宽数字不抖动 |

```css
/* 可直接复用的中文排印基座 */
html {
  line-break: strict;
  overflow-wrap: break-word;
}
body {
  font-family: var(--font-sans);
  font-size: clamp(1rem, 0.96rem + 0.25vw, 1.0625rem); /* 16px ~ 17px */
  line-height: 1.75;
  color: var(--fg);
  background: var(--bg);
}
h1, h2, h3 { text-wrap: balance; line-height: 1.28; }
p { text-wrap: pretty; max-width: 36em; }
.num, table, [data-metric] { font-variant-numeric: tabular-nums; }
::selection { background: color-mix(in srgb, var(--accent) 20%, transparent); color: var(--fg); }
```

---

## 3. Google Stitch 可选零硬绑桥接（借法不借码）

- **默认不依赖 Stitch**：本技能 100% 离线自足，不绑定 Stitch MCP，不要求海外代理或 Google 账号。
- **当用户主动提供 Stitch 设计稿/导出 HTML 时**：
  1. **只吸构图与留白节奏，不直接粘贴源码**；
  2. **立即转写为项目 `DESIGN.md`**：抽象为语义 CSS Token 与上述国内零外链字体栈；
  3. **彻底剥离外部依赖**：删除所有 `fonts.googleapis.com`、`cdn.tailwindcss.com` 运行时脚本与海外图床链接；
  4. **接通真实构建与双视口 QA**后再走 `oc-site publish`。

---

## 4. P1 本地精品中文字体自动子集化引擎（新建 + 改造双模式）

当站点希望摆脱系统默认黑体/宋体、获得真正出版级中文展示字体且保持「**国内秒开零外链、单文件 ≤ 350 KB、100% 离线可用**」时，直接调用 `scripts/subset_cn_font.py`（零额外装包、开箱即用）：

### 4.1 探测本机可用预设与压缩后端

```bash
python3 scripts/subset_cn_font.py list --json
```

- **母版发现优先级**：`--font-file <path>` → `OC_SITE_FONTS_DIR` / `/opt/oc-site-fonts/`（镜像预留 `LxgwWenKai-Regular.ttf`、`LxgwWenKai-Bold.ttf`、`SmileySans-Oblique.ttf`）→ 系统预装 `/usr/share/fonts/opentype/noto/NotoSerifCJK-*.ttc` & `NotoSansCJK-*.ttc`（自动选取 `subfontIndex=2` 即 SC 简体字形）。
- **缺失母版优雅回退**：当指定 `--preset wenkai` 或 `smiley` 但容器尚未预置对应母版时，默认（或 `--fallback`）自动回退到 `serif-sc`（思源宋体 SC）并在 JSON 报告中如实标记 `fallbackUsed: true` 与 `warnings`；仅传 `--strict-font` 时报错退出。
- **WOFF2 三级压缩管线**：优先 Python `brotli`/`brotlicffi` → 缺失时进程内注入 Node 22 原生 `zlib.brotliCompressSync` 兼容层产出标准 `wOF2`（并通过 `TTFont` 往返校验）→ 无 Node 时自动降级为 `woff`（stdlib zlib）。

### 4.2 新建站点实操（Vite + React 工程）

```bash
# 自动扫描 index.html + src/（跳过 node_modules / dist / .vite-cache），输出到 public/fonts/
python3 scripts/subset_cn_font.py build ./my-site \
  --preset serif-sc --weights regular,bold --scope auto --inject --json
```

- 输出目录自动推断：识别到 `package.json`（且目标不是 `dist/`）时自动写入 `<target_dir>/public/fonts/`，并生成 `fonts.css`（定义 `@font-face` + `font-display: swap` + `:root` 变量 `--oc-font-display-cn` / `--oc-font-sans-cn`）与 `LICENSE-FONTS.txt`。
- **智能范围控制 (`--scope auto`)**：全站去重汉字 `<= 1200` 自动走 `all`（全站汉字一字不缺）；超过 `1200` 时自动切 `headings`（只抽标题/导航/按钮/Hero 核心字）并给出告警；可用 `--extra-text` 强制保底并入动态文案，始终包含 ASCII 与中英文标点（`U+0020-007E, U+2010-2027, U+3000-303F, U+FF00-FFEF`）。

### 4.3 改造已有站点实操（静态 HTML 或既有 Vite 工程）

```bash
# 静态站默认输出到 <site>/fonts/；--apply-selectors display 将子集字体安全前置到 h1-h3/.font-serif/.font-display
python3 scripts/subset_cn_font.py build ./existing-site \
  --preset serif-sc --weights regular,bold --inject --apply-selectors display --json
```

- **绝对幂等注入**：在 `index.html`（或 `--html <path>`）使用 `<!-- oc-cn-font:start -->...<!-- oc-cn-font:end -->` 标记块插入 `<link rel="stylesheet" href="./fonts/fonts.css">`。
- **改文案后零心智重跑**：修改页面中文文案后再次执行同一条命令，子集字形数会随新文案自动更新，且标记块原地覆盖、绝不产生重复 `<link>`。
- **保留完整系统兜底与字重保真**：`fonts.css` 始终保留全平台中文 fallback 链与 `font-display: swap`，**绝不输出 `font-synthesis-weight: none`**。

### 4.4 SIL OFL 1.1 合规（硬要求）

按照 SIL Open Font License 1.1 第 3 条（修改版不得沿用保留字体名 Reserved Font Name），`subset_cn_font.py` 对每一个生成的子集字体强制执行：
1. **重写 `name` 表**（`nameID 1 / 2 / 3 / 4 / 6 / 16 / 17` 及 `CFF` 字体名），将 `Noto` / `Source Han` 等保留名替换为非保留子集名：`OCDisplaySerifSC`、`OCDisplaySansSC`、`OCWenKaiSC`、`OCSmileyDisplaySC`；
2. **剥离 `DSIG` 表**（避免裁剪后数字签名失效引发渲染器异常）；
3. **自动写出 `LICENSE-FONTS.txt`**，完整保留上游版权与 SIL OFL 1.1 许可声明；
4. **落盘前 `TTFont` 往返校验**：确保魔数 `wOF2` 合法、`name` 表零保留名残留。
