# 国内零墙外白屏字体规范 & Google Stitch 可选桥接

---

## 1. 国内零墙外白屏字体铁律

`oc-site` 发布的公网站点（`*.congjianai.com`）主要面向国内与跨境访客，**严禁在任何 HTML/CSS 中引用 `fonts.googleapis.com` 或 `fonts.gstatic.com`**（国内直连超时或丢包会导致字体长时间阻塞、布局跳动甚至首屏白屏）。

### 方案 A（默认推荐 · 0 KB 零网络延迟系统高质感字体栈）

覆盖 macOS / iOS、Windows、鸿蒙、小米、Android 与 Linux 现代黑体/衬线体/等宽体，加载速度最快且绝不阻塞：

```css
:root {
  /* 现代界面与正文无衬线（中文黑体全平台对齐） */
  --font-sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB",
    "Microsoft YaHei", "HarmonyOS Sans SC", "MiSans", "Noto Sans SC", "Source Han Sans SC",
    "Segoe UI", Roboto, system-ui, sans-serif;

  /* 编辑 / 杂志 / 画册展示衬线（宋/明体 + 优雅拉丁衬线） */
  --font-serif: "Songti SC", "STSong", "Noto Serif SC", "Source Han Serif SC",
    Georgia, "Times New Roman", serif;

  /* 代码 / 终端 / 财务指标与坐标等宽 */
  --font-mono: "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
}
```

### 方案 B（需要特定拉丁展示字体时 · 随构建本地静态打包）
- 若页面以英文/数字展示字体（如 `Inter`、`Instrument Serif`、`Newsreader`、`IBM Plex Mono`）为重要风格特征，通过 npm 安装对应 `@fontsource-variable/*` 或 `@fontsource/*` 并在入口 CSS `import`，由 Vite 直接打进 `dist/assets/*.woff2`（走本站同源分发，零外链依赖）。
- **体积守恒**：`oc-site` 打包上限为 `25 MiB` / 单文件 `10 MiB`；**切勿**把 15MB+ 全字库中文字体整体塞进 `dist/`（中文正文始终优先走系统黑体栈，仅对拉丁标题或小体积子集做本地打包）。
- **字重保真**：禁止全局写 `font-synthesis-weight: none`，正文强调和标题统一用 `font-weight: 500` / `600` / `700`。

---

## 2. Google Stitch 可选零硬绑桥接（借法不借码）

- **默认不依赖 Stitch**：`site-design-craft` 的完整闭环（`archetypes.md` → `DESIGN.md` → 编码 → `oc-browser` 双视口核验 → `oc-site publish`）100% 离线自足，不绑定 Stitch MCP，也不要求用户配置海外代理或 Google 账号。
- **用户主动提供 Stitch 设计稿/导出物时**：
  1. **只吸构图与节奏，不直接粘贴源码**：读取截图或导出 HTML 的信息分区、留白比例、主次字号差与色彩重心；
  2. **立即转写为项目 `DESIGN.md`**：将视觉决定抽象成语义 CSS 变量与国内零外链字体栈；
  3. **彻底剥离 Stitch 外部依赖与冗余样式**：删除所有 `fonts.googleapis.com`、`cdn.tailwindcss.com` 运行时脚本、超长重复 Tailwind 内联串与无效占位链接；
  4. **按 `site-publishing` 规范接通真实前端构建与后端能力**，再走 `oc-browser` 双视口自检发布。
