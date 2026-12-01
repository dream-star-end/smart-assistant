# 双代反 AI 味红线清单 & `oc-browser` 发布前视觉自检

---

## 1. 第一代 AI 味红线（发现即改）

- [ ] **紫蓝赛博霓虹默认盘**：未经用户要求套用 `#6366f1 → #a855f7 → #ec4899` 渐变底或暗黑紫光晕。
- [ ] **背景模糊发光光球（Glow Blobs）**：在 Hero 背后塞大块 `filter: blur(80px)` 彩色圆球充当“氛围”。
- [ ] **大标题渐变字**：给主标题加 `background-clip: text; color: transparent` 彩虹/荧光渐变。
- [ ] **无因果装饰动画**：卡片自己上下漂浮、按钮静置时持续呼吸发光、聚焦输入框持续脉动闪烁。
- [ ] **空洞假文案与假指标**：“赋能未来 / 下一代 AI 革命 / 99.99% 满意度 / 10,000+ 企业信赖”或 Lorem Ipsum。

## 2. 第二代 AI 味红线（隐蔽塑料感，同样发现即改）

- [ ] **全站千篇一律模板骨架**：「居中大字 + 两个胶囊按钮 + 3 张等宽图标卡 + 3 列定价表」生搬硬套到工具站、作品集或内容站。
- [ ] **膨胀枕头圆角 + Bento 格子墙**：所有盒子无脑 `rounded-2xl`/`rounded-3xl`、厚边框、卡片里再套小卡片。
- [ ] **塑料高光斜面按钮**：按钮/进度条堆叠生硬的顶部白色 `linear-gradient` 高光和彩色外发散阴影。
- [ ] **灰糊一片或暗色刺眼**：浅色二级/三级文字拉不开层次；深色所有面板色值挤在一起，或深色 Tooltip 反色跳出纯白方块。
- [ ] **中文字重塌陷与墙外白屏**：设置 `font-synthesis-weight: none` 导致中文粗体发虚，或外链 `fonts.googleapis.com` 导致国内打开阻塞。
- [ ] **工具站本末倒置**：用户要交互小工具，首屏却铺满 800px 营销口号把真正工具挤到折叠线以下。

---

## 3. 发布前自动化 QA 与 `oc-browser` 双视口真截图自检

### 3.1 优先使用一体化自动化脚本（推荐）

发布前先跑离线快检，再一键运行 `scripts/site_visual_qa.py`（自动启停本地服务、非破坏性管理标签页、采集桌面 `1440×900` 与移动 `390×844` DOM/控制台/网络指标并落盘 PNG）：

```bash
# 1) <200ms 离线静态预检
oc-site audit ./dist

# 2) 双视口真视觉 QA（自动输出 desktop-1440x900.png 与 mobile-390x844.png）
python3 /run/oc/claude-config/skills/site-design-craft/scripts/site_visual_qa.py ./dist --slug my-site
# 若为全栈项目，补充 --api ./server/api.ts；若已自启本地预览，可直接传 --url http://127.0.0.1:8787
```

### 3.2 手动 `oc-browser` 双视口等价命令（调试参考）

如需手动复现某页面状态，先启动本地预览（`oc-site dev ./dist --port 8787` 或 `npx vite preview --port 4173 --strictPort`）。

> **非破坏性标签页习惯**：先执行 `oc-browser tab-list` 检查是否已有活跃会话。若已有会话，使用 `oc-browser tab-new <url>` 开独立 QA 标签页，检查完成后**仅关闭自己新建的标签页**（`oc-browser tab-close <idx>`）并 `oc-browser tab-select <原idx>` 切回，**切勿对已有用户会话执行 `oc-browser close`** 以免误关用户登录态！仅当原本无存活会话、由本轮通过 `OPENCLAUDE_BROWSER_OPEN_IF_IDLE=1 oc-browser open <url>` 独占新建会话时，才在收尾时执行 `oc-browser close`。

```bash
# 0) 探测会话并打开预览页（已有会话用 tab-new，空闲时用 OPENCLAUDE_BROWSER_OPEN_IF_IDLE=1 open）
oc-browser tab-list
# 若已有会话：oc-browser tab-new http://127.0.0.1:8787
# 若无会话：OPENCLAUDE_BROWSER_OPEN_IF_IDLE=1 oc-browser open http://127.0.0.1:8787

# 1) 桌面端 1440×900 视口检查与截图
oc-browser resize 1440 900
oc-browser eval "() => JSON.stringify({
  overflowX: document.documentElement.scrollWidth > window.innerWidth,
  scrollW: document.documentElement.scrollWidth,
  innerW: window.innerWidth,
  title: document.title,
  brokenImgs: [...document.images].filter(i => !i.complete || i.naturalWidth === 0).map(i => i.src),
  googleFontsLinks: [...document.querySelectorAll('link[href]')].map(l => l.href).filter(h => /fonts\.g(oogleapis|static)\.com/i.test(h))
})"
oc-browser screenshot --filename=/home/agent/.openclaude/generated/site-qa-desktop.png

# 2) 移动端 390×844 视口检查与截图
oc-browser resize 390 844
oc-browser eval "() => JSON.stringify({
  overflowX: document.documentElement.scrollWidth > window.innerWidth,
  scrollW: document.documentElement.scrollWidth,
  innerW: window.innerWidth
})"
oc-browser screenshot --filename=/home/agent/.openclaude/generated/site-qa-mobile.png

# 3) 查看控制台报错与网络请求
oc-browser console error
oc-browser requests

# 4) 清理：已有会话仅 tab-close 刚才新建的 QA 标签页；独占新建会话才执行 oc-browser close
```

### 自检放行标准（全部满足才执行 `oc-site publish`）
1. **确定性硬门槛 40/40（详见 `references/qa-rubric.md`）**：`overflowX === false`（桌面 & 移动双端）、`brokenImgs.length === 0`、`googleFontsLinks.length === 0`、无未捕获控制台报错与 4xx/5xx 资源请求、移动端主按钮触控靶 `≥ 44×44px`、`oc-site audit` 零 error。
2. **肉眼读图核验（总分 ≥ 85/100）**：用 `read_file` 查看 `desktop-1440x900.png` 与 `mobile-390x844.png`（或手动生成的 `/home/agent/.openclaude/generated/site-qa-desktop.png` 与 `site-qa-mobile.png`），确认：
   - 首屏 3 秒内看懂网站用途且主操作清晰可达；
   - 中英文排版与粗细层次自然、对比度清晰、无错位/重叠/文字截断；
   - 视觉气质贴合 `DESIGN.md` 选定原型，无上述第一/二代 AI 味痕迹。
3. **最多 2 轮有界自纠**：若任一项不达标，按扣分点修改样式或布局后重新构建并复跑验证（最多 2 轮）；若因浏览器人工接管降级为 `static_fallback`，交付时诚实标注已检项与未检项。
