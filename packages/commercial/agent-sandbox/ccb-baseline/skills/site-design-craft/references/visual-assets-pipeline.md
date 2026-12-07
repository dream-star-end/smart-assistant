# 零外链真实视觉资产闭环（Visual Assets Pipeline）

> **核心铁律**：普通人建站时不会自带高清摄影素材，而「无图纯色块 / 简陋内联 SVG 假装照片」显廉价，「前端直连海外图床」在国内必裂图或龟速。本流水线强制 **构建期生成或本地化 → Pillow 自动缩放压 WebP → 落盘 `public/images/` 相对路径随站打包**，实现国内秒开、零破图、远低于 `oc-site` 25 MiB 预算上限。

---

## 1. 硬禁令（零容忍）

1. **严禁部署产物直连海外图床**：最终 HTML / CSS / JS 中**绝对禁止**出现 `images.unsplash.com`、`images.pexels.com`、`upload.wikimedia.org`、`image.pollinations.ai`、`picsum.photos` 等外部图片 URL（`oc-site audit` 与 `site_visual_qa.py` 将直接拦截报错）。
2. **严禁用 Emoji 或潦草手画 SVG 顶替真实摄影**：菜品、咖啡、门店空间、作品集照片、人物与商品**必须使用真实高质感位图（`.webp`）**；禁止用 ☕ / 📷 等 Unicode emoji 充当 UI 图标系统，禁止手写几十行歪斜 `<path>` SVG 假装实景插画。
3. **严禁单张未压缩巨图拖爆预算**：所有落地图片必须过 `scripts/optimize_images.py` 统一转 WebP 并守住单张体积预算。

---

## 2. 容器实测视觉资产三级供给通道（按序执行，绝不瞎猜命令）

> 以下 CLI 参数与返回状态均经本容器真实探针核验（不写未核实或不存在的命令）：

### 通道 ①：平台原生 AI 生图（优先尝试，快速失败不空等）
当需要高度定制的品牌 Hero、门店空间或统一风格摄影图时，按以下实测参数调用：

1. **首选快速探测：`mmx image generate`**（MiniMax 生图封装，无额度时约 `2s` 快速返回失败码，不阻塞）
   ```bash
   mmx image generate \
     --prompt "warm morning sunlight pouring over minimalist ceramic V60 pour-over coffee on oak counter, editorial food photography, clean composition, no text" \
     --aspect-ratio 16:9 --n 1 --out raw-images/hero-cafe.jpg
   ```
   - 失败判定：若返回 `MINIMAX_UPSTREAM_ERROR`（如 `insufficient balance`）或非零退出码，**不要循环重试**，立即进入下一步。

2. **备选平台生图：`oc-muse image`**（Meta Muse 桥接，需 Muse bridge 在线）
   ```bash
   oc-muse image \
     "warm morning sunlight pouring over minimalist ceramic V60 pour-over coffee on oak counter, editorial photography" \
     --orientation landscape --format webp --timeout 35 --json
   ```
   - 失败判定：若输出 JSON 含 `MUSE_BRIDGE_OFFLINE`、`MUSE_NOT_ENABLED` 或 `MUSE_INSUFFICIENT_CREDITS`，**立即停止重试并切入通道 ②**（实测当 bridge 离线时队列等待较久，切勿重复提交多条任务）。

### 通道 ②：构建期开放许可真图本地化（实测 0.8–1.2s 稳定可用）
当平台生图通道暂时无额度或桥接离线时，**在构建期（Build Time）**通过 Wikimedia Commons 官方开放接口检索 **CC0 / Public Domain / CC-BY** 高清摄影图，下载至临时目录 `raw-images/` 后立即用 `optimize_images.py` 压缩为本地 WebP 落盘 `public/images/`：

```bash
python3 - <<'PY'
import json, urllib.parse, urllib.request
from pathlib import Path

query = "pour over coffee filetype:bitmap"
params = urllib.parse.urlencode({
    "action": "query", "format": "json", "generator": "search",
    "gsrsearch": query, "gsrnamespace": "6", "gsrlimit": "6",
    "prop": "imageinfo", "iiprop": "url|size|mime|extmetadata", "iiurlwidth": "1400"
})
req = urllib.request.Request(
    f"https://commons.wikimedia.org/w/api.php?{params}",
    headers={"User-Agent": "OpenClaudeSiteCraft/1.0"}
)
with urllib.request.urlopen(req, timeout=10) as r:
    pages = list(json.loads(r.read()).get("query", {}).get("pages", {}).values())

out = Path("raw-images"); out.mkdir(exist_ok=True)
for i, p in enumerate(pages):
    ii = (p.get("imageinfo") or [{}])[0]
    lic = ii.get("extmetadata", {}).get("LicenseShortName", {}).get("value", "")
    url = ii.get("thumburl") or ii.get("url")
    w, h = ii.get("width", 0), ii.get("height", 0)
    if url and w >= 1000 and any(k in lic.upper() for k in ("CC0", "PUBLIC DOMAIN", "CC BY")):
        print(f"[{i}] {w}x{h} | {lic} | {p.get('title')}")
        data = urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "OpenClaudeSiteCraft/1.0"}), timeout=12).read()
        (out / f"photo-{i:02d}.jpg").write_bytes(data)
PY
```

- **合规与整洁署名**：若使用了 CC-BY / CC-BY-SA 图源，在页脚最后一行写一句简短署名（如「部分氛围摄影素材来自 Wikimedia Commons 开放许可（CC0 / CC BY），已本地压缩打包」），**严禁在页脚铺满 10+ 条鸣谢链接形成鸣谢墙**。
- **清理临时目录**：压图完成后务必删除 `raw-images/`，不要将未压缩原图打进最终发布目录 `dist/`！

### 通道 ③：非摄影类视觉载具（严禁滥用生图替代界面与图表）

| 视觉需求 | 正确载具 | 严禁做法 |
|---|---|---|
| **软件/工具产品界面**（如 Mac 截图工具、播客编辑器、SaaS） | 用干净 HTML/CSS/JS 绘制**真实可交互的产品窗口外壳**（macOS 标题栏 / 浏览器视窗 / 波形与对比滑块） | 用 AI 生成文字乱码的假 UI 截图，或只靠纯文字介绍产品 |
| **架构图 / 流程图 / 原理示意图** | 容器内置 `oc-diagram input.typ --svg`（或 `--png`）或精确几何 SVG（线条/节点/标签清晰） | 手写潦草涂鸦风 SVG 人物/场景 |
| **UI 小图标**（≤24px） | `lucide-react` **按需具名导入**（`import { Coffee, Calendar } from 'lucide-react'`）或统一 `stroke-width: 1.75` 的精简内联 `<svg>` | `import * as Icons from 'lucide-react'`（打爆打包体积）或用 Unicode emoji 充当图标 |
| **数据可视化 / 算力对比** | 轻量语义柱状条、表格与等宽数字对齐（`tabular-nums`） | 放无真实数据的装饰性假折线图 |

---

## 3. 自动缩放、统一裁切与 WebP 压图预算脚本（`optimize_images.py`）

任何进入站点的位图都必须通过容器已安装 Pillow（`PIL 12.3.0`）的 `scripts/optimize_images.py` 批量处理并校验体积预算：

```bash
# 1) 批量压图并自动按文件名识别角色（hero*/banner*/cover* -> hero；gallery*/photo*/work* -> gallery；其余 -> card）
python3 /run/oc/claude-config/skills/site-design-craft/scripts/optimize_images.py \
  ./raw-images --output ./public/images --manifest ./public/images/manifest.json --json --strict

# 2) 作品集或整齐卡片网格需要严格统一长宽比居中裁切时，附加 --aspect（如 4:3 / 3:2 / 16:9 / 1:1）
python3 /run/oc/claude-config/skills/site-design-craft/scripts/optimize_images.py \
  ./raw-images/gallery --output ./public/images --role gallery --aspect 3:2 --json --strict
```

### 体积与分辨率硬预算表

| 角色（`--role`） | 自动匹配文件名关键词 | 最大宽度 | 单张体积预算 | 典型用途 |
|---|---|---:|---:|---|
| **`hero`** | `hero` / `banner` / `cover` / `masthead` | `1600px` | **≤ 250 KB** | 首屏主图、全幅氛围横幅 |
| **`gallery`** | `gallery` / `lightbox` / `work` / `photo` / `film` | `1600px` | **≤ 220 KB** | 摄影/设计作品集高清大图（Lightbox） |
| **`card`**（默认） | 其他文件名 | `1000px` | **≤ 120 KB** | 菜品/豆单卡、案例图、空间分镜 |
| **`thumb`** | `thumb` / `avatar` / `mini` | `640px` | **≤ 60 KB** | 小头像、缩略列表项 |

> **整站资产总量建议**：常规展示站图片总计控制在 **0.5–2.5 MiB**（远低于 `oc-site` 25 MiB 上限），所有 `<img>` 必须写明 `width`、`height`（或 CSS `aspect-ratio` + `object-fit: cover`）与有意义的中文 `alt`，首屏主图加 `fetchpriority="high"`，折叠线以下图片加 `loading="lazy" decoding="async"`。
