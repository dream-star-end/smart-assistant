# 项目级 `DESIGN.md` 契约模板（编码前先落盘）

先运行 `scripts/design_recommend.py "<用户原话>"`，再在项目根目录创建 `DESIGN.md`（控制在 55–90 行内），把生意分类、蓝图、视觉资产清单、色板 Token、中文排印与微交互一次锁定：

```markdown
# DESIGN.md — <项目名称>

## 1. 生意分类、蓝图与审美原型（基于 design_recommend.py 路由）
- **`site-kind`**：<place / service / product / portfolio / event / software / utility>
- **场景蓝图**：<personal-home / local-shop / product-landing / event-signup / portfolio-showcase / interactive-utility>
- **选定原型与去重分组**：<如 Botanical / Craft Commerce（botanical-green-light），明确避开默认暖奶油+陶土红撞车>
- **目标用户与首屏硬事实**：<一句话说清谁来访问、3 秒内完成什么主动作、首屏呈现哪 1 个真实硬事实>

## 2. 色彩系统（严格单主强调色 <8%，全量 WCAG AA 校验）
| 角色 | Token | 色值 | 对比度目标 |
|---|---|---|---|
| 页面画布 | `--bg` | `#...` | — |
| 卡片表面 | `--surface` | `#...` | 与 `--bg` 清晰分层 |
| 浮层/弹层 | `--elevated` | `#...` | 与 `--surface` 清晰分层 |
| 一级文字 | `--fg` | `#...` | vs `--bg` ≥ 10:1 |
| 二级文字 | `--muted` | `#...` | vs `--bg` ≥ 5.5:1 |
| 三级元信息 | `--faint` | `#...` | vs `--bg` ≥ 4.5:1 |
| 唯一主强调色 | `--accent` / `--on-accent` | `#...` / `#...` | 屏幕面积 < 8%，对比度 ≥ 4.5:1 |
| 细发丝边框 | `--border` | `rgba(...)` | 1px 发丝线（与阴影二选一，不做幽灵卡） |

## 3. 国内零外链字体栈、中文排印标尺与微交互 Token
- **字体方案**：<西文在前 + 国内零延迟系统中文栈，严禁 `fonts.googleapis.com` 与 `font-synthesis-weight: none`>
- **排印标尺**：Hero `clamp(2rem, 1.3rem + 3vw, 3.6rem)` / 正文 `16px–17px` / 行高 `1.7–1.8` / 长文 `max-width: 36em`（28–34 字）/ `line-break: strict` / `text-wrap: balance` / 数字 `tabular-nums`
- **微交互与浏览器表面**：`--ease-out: cubic-bezier(0.23, 1, 0.32, 1)` / 按钮 `:active { transform: scale(0.97); }` / 低频动效 `<300ms` / 严禁 `transition: all` / 主题化 `::selection` 与 `:focus-visible`

## 4. 本地视觉资产清单（100% 本地 WebP，零海外图床直连）
| 槽位 | 本地路径 | 角色与预算 | 内容说明 |
|---|---|---|---|
| 首屏主图 | `./images/hero-*.webp` | `hero` (≤250KB) | <如：自然光手冲咖啡实景 / 胶片代表作> |
| 内容/画廊图 | `./images/card-*.webp` 或 `gallery-*.webp` | `card` (≤120KB) / `gallery` (≤220KB) | <统一裁切比例，如 4:3 / 3:2> |
| 界面/图示 | <纯代码真实产品窗口外壳 / oc-diagram / lucide-react 具名图标> | — | <无涂鸦 SVG，无 emoji 图标> |

## 5. 自上而下板块节奏（严禁首屏后退化为连续三栏文字卡片墙）
1. **顶部栏**：品牌标识 + ≤4 个真实锚点导航 + 1 个动词级主操作按钮
2. **首屏（Above the Fold）**：<左文右实景/产品视窗 或 全幅画作 或 直达计算器工作区>
3. **中段结构（交替视觉载具）**：<菜单/规格矩阵 / 交互演示切换 / 画廊+Lightbox / 时间轴议程，绝不连续两屏同构三栏文字卡>
4. **收口与页脚**：真实可提交表单或明确主 CTA + 诚实元信息（未提供地址电话不胡编）+ 单行图源署名（如有）

## 6. 本项目反 AI 味与发布硬禁令
- 禁止 `fonts.googleapis.com` / `fonts.gstatic.com` 及海外图床（`unsplash`/`pexels`/`wikimedia`/`pollinations`）前端直连
- 禁止三代 AI 味：紫蓝霓虹、模糊光球、渐变大字、无脑暖奶油+陶土红、正文 emoji 图标、`01/02/03` 无意义编号卡、左彩条圆角卡、卡片套卡片、`transition: all`
- 禁止死链（`href="#"`）、无响应按钮、假表单、Lorem Ipsum 与虚构统计/真实格式手机号
- 发布前须通过 `oc-site audit` + `site_visual_qa.py`（桌面首屏 + 整页/中下屏 + 移动 `390×844`）并经 `read_file` 亲眼审图（≤2 轮自纠）
```
