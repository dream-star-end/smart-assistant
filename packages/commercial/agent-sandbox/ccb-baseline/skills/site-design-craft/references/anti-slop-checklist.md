# 三代反 AI 味红线、微交互工艺表 & 发布前双视口视觉自检

> 整合第一/二代反 AI 味红线、2026 新一代 AI 味防撞车规则（`anthropics/skills` + `huashu-design`）、`impeccable` `craft-floor` 底线、`emilkowalski` 微交互与动效频率表，以及 `oc-browser` 双视口自动化 QA 协议。

---

## 1. 第一代 AI 味红线（发现即改）

- [ ] **紫蓝赛博霓虹默认盘**：未经用户要求套用 `#6366f1 → #a855f7 → #ec4899` 渐变底、紫罗兰强调色或暗黑紫光晕。
- [ ] **背景模糊发光光球（Glow Blobs）**：在 Hero 背后塞大块 `filter: blur(60px+)` 彩色圆球充当“氛围”。
- [ ] **大标题渐变字**：给主标题加 `background-clip: text; color: transparent` 彩虹/荧光渐变。
- [ ] **无因果装饰动画**：卡片自己上下漂浮、按钮静置时持续呼吸发光、每个区块机械 `fade-up` 进场。
- [ ] **空洞假文案与假指标**：“赋能未来 / 下一代 AI 革命 / 99.99% 满意度 / 10,000+ 企业信赖”或 Lorem Ipsum。

## 2. 第二代 AI 味红线（隐蔽塑料感，同样发现即改）

- [ ] **全站千篇一律模板骨架**：「居中大字 + 两个胶囊按钮 + 3 张等宽图标卡 + 3 列定价表」生搬硬套到工具站、作品集或实体门店。
- [ ] **膨胀枕头圆角 + 卡片套卡片**：所有盒子无脑 `rounded-2xl`/`rounded-3xl`、卡片内部再套带边框和阴影的小卡片（全站嵌套深度 ≤2 层，高度层级只声明一次：边框 OR 柔和偏移阴影，拒绝同时叠 1px 边框 + 宽大模糊阴影的「幽灵卡」）。
- [ ] **塑料高光斜面按钮**：按钮/进度条堆叠生硬顶部白色 `linear-gradient` 高光与彩色外发光阴影。
- [ ] **灰糊一片或暗色刺眼**：浅色二级/三级文字拉不开层次；深色所有面板色值挤在一起，或深色 Tooltip 反色跳出纯白方块；在彩色底面上用死灰文字而非同色相低明度调色。
- [ ] **中文字重塌陷与墙外白屏**：设置 `font-synthesis-weight: none` 导致中文粗体发虚，或外链 `fonts.googleapis.com` / 海外图床（`unsplash` / `pexels` / `wikimedia` 前端直连）。
- [ ] **工具站本末倒置**：用户要交互计算器/工具，首屏却铺满 800px 营销口号把核心功能挤出折叠线。

## 3. 第三代（2026 新一代）AI 味防撞车与 Craft Floor 底线

吸收 `huashu-design`、`impeccable/craft-floor.md` 与 `anthropics/skills` 实测特征：

- [ ] **无脑默认「暖奶油 `#F4F1EA` + 陶土红 `#D97757`」撞车**：该配色本身不丑，但跨行业反复出现就是 2026 头号 AI 聚类指纹！先跑 `scripts/design_recommend.py` 按真实行业路由差异化色板（如咖啡馆用燕麦纸+松绿、作品集用暗房炭黑+银白、工具站用高对比清晰蓝、软件用瑞士信号橙）。
- [ ] **正文 / 标题滥用 Emoji 当图标**：严禁用 ☕ 🚀 ✨ 📌 📷 等 Unicode emoji 替代设计图标或堆满标题/列表项；图标必须使用 `lucide-react` 具名导入或统一线宽的精简矢量 SVG。
- [ ] **无意义 `01 / 02 / 03` 编号卡与全大写眉标（Eyebrow/Kicker）**：内容本身不是时间/步骤序列时严禁强加 `01 / 02 / 03` 编号；不要在每个章节标题上方强塞一行全大写稀疏英文字标，让主标题自己立住。
- [ ] **圆角卡片左彩条（Side-Stripe Border）**：严禁给圆角盒子单侧画一根粗彩条（`border-left: 4px solid`），改用完整细边框、浅色底纹或清晰前导标签。
- [ ] **首屏之后退化为「小标题 + 连续三栏文字卡片墙」**：首屏之后严禁连续两屏出现同构三栏纯文字框！每屏必须切换视觉载具（实景摄影、产品界面外壳、可交互演示、对比矩阵、时间轴、大图画廊）。
- [ ] **浏览器默认表面未主题化（Impeccable Craft Floor）**：顺手主题化 `::selection` 选中色、`caret-color`、`:focus-visible` 焦点环、`text-underline-offset` 与表格 `tabular-nums`，这是让站点瞬间像资深人类工作室手笔的最低成本细节。
- [ ] **严禁 `transition: all`**：必须显式声明具体过渡属性（仅过渡 `transform`、`opacity`、`background-color`、`border-color`、`color`），严禁过渡 `width`/`height`/`padding`/`margin` 触发布局抖动。

---

## 4. 微交互与动效工艺表（吸收 `emilkowalski/skills`）

### 4.1 动效频率决策表（先问“用户一天看几次”）

| 触发频率 | 典型组件 | 动效决策 |
|---|---|---|
| **高频（100+ 次/天）** | 快捷键切换、命令面板、筛选计数即时切换 | **零动画**（即时响应才显快） |
| **中频（数十次/天）** | 列表悬停、普通导航切换、连续 Tooltip 切换 | **极轻或 100–160ms 色值切换**（相邻 Tooltip 跳过延迟） |
| **低频（偶发）** | 下拉菜单、Popover、弹窗 Modal、抽屉、Toast、Lightbox | **标准克制动效（<300ms；Modal/Drawer 上限 400ms）** |
| **首访 / 关键反馈** | 首屏一次入场、表单提交确认、复制成功反馈 | **1 处克制签名反馈**（不阻断交互） |

### 4.2 必落地的 6 条微交互硬规范

```css
:root {
  --ease-out: cubic-bezier(0.23, 1, 0.32, 1);       /* 进场/退场/交互响应默认缓动（严禁 ease-in） */
  --ease-in-out: cubic-bezier(0.77, 0, 0.175, 1);   /* 屏内位移/切换 */
}

/* 1) 按钮按压实体手感：任何可点主按钮必加 :active scale(0.97) */
.btn {
  transition: transform 140ms var(--ease-out), background-color 160ms ease, border-color 160ms ease;
}
.btn:active {
  transform: scale(0.97);
}

/* 2) Popover/下拉菜单从触发器原点展开，严禁 scale(0) 凭空出现（Modal 居中例外） */
.popover {
  transform-origin: var(--transform-origin, top left);
  transition: transform 180ms var(--ease-out), opacity 180ms var(--ease-out);
}
.popover[data-closed] {
  opacity: 0;
  transform: scale(0.96);
}

/* 3) 仅在真实指针设备上触发 hover 放大，防止手机点击产生粘滞 hover */
@media (hover: hover) and (pointer: fine) {
  .photo-frame img {
    transition: transform 280ms var(--ease-out);
  }
  .photo-frame:hover img {
    transform: scale(1.03);
  }
}

/* 4) 尊重系统减少动态效果偏好：去掉位移动画，保留轻柔淡入 */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
```

---

## 5. 发布前自动化 QA 与 `oc-browser` 双视口真截图自检

### 5.1 一体化自动化脚本（推荐）

```bash
# 1) <200ms 离线静态预检（拦截超限体积、墙外字体、海外图床、密钥/localhost泄漏、死链与假文案）
oc-site audit ./dist

# 2) 双视口 + 整页长图真视觉 QA（采集桌面 1440×900、整页/中下屏、移动 390×844，并检测死链/假表单/全页对比度/反AI味）
python3 /run/oc/claude-config/skills/site-design-craft/scripts/site_visual_qa.py ./dist --slug my-site
# 若为全栈项目，补充 --api ./server/api.ts；若已自启本地预览，可直接传 --url http://127.0.0.1:8787
```

### 5.2 手动 `oc-browser` 双视口等价命令（调试参考）

> **非破坏性标签页习惯**：先执行 `oc-browser tab-list` 检查是否已有活跃会话。若已有会话，使用 `oc-browser tab-new <url>` 开独立 QA 标签页，检查完成后**仅关闭自己新建的标签页**（`oc-browser tab-close <idx>`）并切回原标签页，**严禁对已有用户会话执行 `oc-browser close`**！仅当原本无存活会话、由本轮通过 `OPENCLAUDE_BROWSER_OPEN_IF_IDLE=1 oc-browser open <url>` 独占新建会话时，才在收尾时执行 `oc-browser close`。

```bash
oc-browser tab-list
# 桌面 1440×900 + 移动 390×844 核验溢出、破图、外链字体/图床与控制台报错
oc-browser resize 1440 900
oc-browser screenshot --filename=/home/agent/.openclaude/generated/site-qa-desktop.png
oc-browser resize 390 844
oc-browser screenshot --filename=/home/agent/.openclaude/generated/site-qa-mobile.png
oc-browser console error
oc-browser requests
```

### 5.3 自检放行标准（全部满足才执行 `oc-site publish`）
1. **确定性硬门槛 40/40（见 `references/qa-rubric.md`）**：双端 `overflowX === false`、`brokenImages === 0`、零海外字体与海外图床外链、零死链/孤立按钮/无反馈假表单、全页 WCAG AA 对比度达标、零控制台报错与 4xx/5xx、移动端触控热区 `≥ 44×44px`、`oc-site audit` 零 error。
2. **肉眼读图核验（总分 ≥ 85/100）**：必须用 `read_file` 查看桌面首屏、桌面长图/中下屏图与手机端截图，确认首屏 3 秒看懂、中下屏视觉连贯不退化为文字卡片墙、零三代 AI 味。
3. **最多 2 轮有界自纠**：不达标则定点修复 → 重建 → 重跑 QA → 复看截图（上限 2 轮）；遇 `static_fallback` 时诚实标注已检项与未检项。
