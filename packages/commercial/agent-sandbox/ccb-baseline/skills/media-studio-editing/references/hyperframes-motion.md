# HyperFrames 可编程动态包装指南（`oc-studio motion` · Apache 2.0）

针对片头/章节大标题、科普重点术语批注、高光金句字幕卡与多指标对比数据卡，生成式 AI 视频模型容易出现小字笔画粘连、数字跳变或排版歪斜。此时应采用**确定性可编程动态包装（Programmatic Motion Graphics）**渲染出帧级精准、字字锐利的 1080p/竖屏 MP4 片段，再经 `oc-studio upload` 无缝编入媒体工坊时间轴。

---

## 一、开源许可与安全合规硬红线（必守）

1. **严守 Apache 2.0 / MIT 许可边界**：
   - 平台官方唯一选型为 **`HyperFrames`**（`heygen-com/hyperframes`，**Apache-2.0 许可**），底层采用标准 HTML5 / CSS3 与确定性时间轴驱动渲染。
   - **绝对禁止安装、引入、脚手架生成或推荐 AGPL-3.0 传染性许可组件及 Remotion（`remotion` / `@remotion/*`）**。即便用户口头提到“用代码做动画卡片”，也一律路由至 Apache 2.0 的 `oc-studio motion`（`HyperFrames`）完成。
2. **中文字体与离线自包含确定性**：
   - 容器渲染严禁外链不可靠的境外 WebFont CDN（防止无外网或超时退化为方框豆腐块 `□□□`）。
   - 统一使用 `oc-studio motion scaffold` 内置的 CJK 安全字体栈：`Noto Sans CJK SC, PingFang SC, Microsoft YaHei, sans-serif`，确保中英文、数字与标点在无头浏览器中 100% 确定性锐利呈现。
3. **XSS 转义与路径安全**：
   - 动态文案写入包装模板时优先通过 `oc-studio motion scaffold` 自动完成严格 HTML/JS 转义，严禁将未转义外部文本直接拼接为可执行代码，输出目录严禁包含 `..` 路径穿越。

---

## 二、`oc-studio motion` 六步端到端标准流水线

### Step 1：渲染环境探活（`preflight`）

动手生成包装前先探活，零猜测确认容器内无头渲染四件套状态：

```bash
oc-studio motion preflight --json
```

- 检查项：`node` 运行时、无头浏览器（`google-chrome` / `chromium`）、`ffmpeg` 编码器、以及 `hyperframes`（本地或 `npx`）可用性。
- 若返回 `ready: false`（或在 `render` 时报 `STUDIO_MOTION_DEPS_MISSING`），读取返回的 `missing` 与 `guidance` 字段如实说明，切勿强行盲装非白名单软件或切换 AGPL 工具。

### Step 2：4 大高审美模板脚手架生成（`scaffold`）

`oc-studio motion scaffold` 会在目标目录一键生成符合 HyperFrames 规范的 `index.html`（含 `data-composition-id`、`data-width`、`data-height`、`data-duration`、`data-fps` 声明与确定性时间轴动画）与 `hyperframes.json` 清单：

```bash
# 示例 1：电影感章节大标题卡（16:9 横屏，3.5 秒）
oc-studio motion scaffold \
  --template title_card \
  --title "第一章 · 事件视界之外" \
  --subtitle "引力透镜如何扭曲黑洞背后的星光" \
  --accent "ASTROPHYSICS · 01" \
  --duration 3.5 \
  --width 1920 --height 1080 --fps 30 \
  --theme cinema \
  --out-dir ./motion-ch1 \
  --json

# 示例 2：多维核心指标数据卡（支持多组 --metric k=v）
oc-studio motion scaffold \
  --template data_card \
  --title "M87* 黑洞观测关键参数" \
  --subtitle "事件视界望远镜（EHT）实测基线" \
  --accent "VERIFIED DATA" \
  --metric "质量=65 亿倍太阳质量" \
  --metric "距离地球=5500 万光年" \
  --metric "视界直径=约 380 亿公里" \
  --duration 4.5 \
  --width 1920 --height 1080 --fps 30 \
  --theme dark \
  --out-dir ./motion-data \
  --json
```

#### 4 大内置模板选型对照表

| `--template` 枚举 | 视觉结构与动效特征 | 必填 / 推荐参数 | 最佳剪辑插入位置 |
|---|---|---|---|
| `title_card` | 居中/黄金分割大标题 + 眉标微章（`accent`）+ 副标题渐次滑入与细线延展 | `--title`、`--subtitle`、`--accent`，推荐 `2.5s–4.0s` | 片头开场定调、多章节科普/汇报的段落分隔 |
| `callout_card` | 聚焦式术语定义框 + 左侧强调色竖条 + 核心概念拆解说明 | `--title`（术语名）、`--subtitle`（一句话释义）、`--accent`（分类标签），推荐 `3.0s–4.5s` | 旁白抛出专业名词、公式概念或架构要点时配合 L-cut 切入 |
| `highlight_caption` | 大字号高对比金句排印 + 关键词视觉高亮背板 | `--title`（核心金句 ≤18 字）、`--subtitle`（出处或补充说明），推荐 `2.5s–3.5s` | 观点高潮处、访谈核心洞察提炼、短视频前 2 秒黄金钩子 |
| `data_card` | 顶部标题栏 + 响应式网格指标卡（大号等宽数字 + 单位标签交错入场） | `--title` + 2 至 4 组 `--metric "标签=数值"`，推荐 `3.5s–5.0s` | 实验结论对比、财报/研报核心指标展示、性能基准评测 |

> **画幅分辨率与主题匹配**：
> - 横屏 `16:9`：`--width 1920 --height 1080`（720p 草稿可用 `1280×720`）；
> - 竖屏 `9:16`：`--width 1080 --height 1920`；
> - 方形 `1:1`：`--width 1080 --height 1080`；
> - `--theme` 支持 `dark`（现代深色科技蓝灰）、`cinema`（电影高反差黑金/冷银，配 `grade: "film"` 最搭）、`light`（清爽学术浅灰白）。

### Step 3：静态契约检查与关键帧快照验证（`lint` & `check`）

正式渲染成片前，直接在包装工程目录执行 `oc-studio motion check`（自动挂载容器内 Playwright `chrome-headless-shell`，一次性完成静态 lint、运行时校验、WCAG 对比度与 Craft 构图检查），亦可直接调 `hyperframes lint` / `hyperframes check --snapshots` 细分排查：

```bash
oc-studio motion check ./motion-data --snapshots --json
# 或在工程目录内直接调用底层 CLI：
cd ./motion-data && hyperframes lint && hyperframes check --snapshots
```

### Step 4：分级质量渲染并自动上传入库（`render`）

`oc-studio motion render` 以纯参数数组安全调用 `hyperframes render`（无 shell 注入风险），传入 `--project <pid>` 时会在渲染完成后**自动校验 magic-byte 并上传至当前媒体工坊项目资产库**，直接返回 `assetId` 与 64 位 `blobSha`：

```bash
# 快速排版草稿预览（--quality draft）
oc-studio motion render ./motion-data --quality draft --out /home/agent/.openclaude/generated/data-draft.mp4 --json

# 正式交付级渲染并直传项目（--quality delivery --project <pid>）
oc-studio motion render ./motion-data \
  --quality delivery \
  --out /home/agent/.openclaude/generated/data-card.mp4 \
  --project <pid> \
  --json
```

- `--quality` 三档选型：
  - `draft`：极速验证进出场节奏与文字换行；
  - `looks`：中等采样核对色彩对比度、阴影层次与与正片 `grade` 的融合度；
  - `delivery`：最终合成入轨必选，全帧率高码率纯净输出。

### Step 5：单独上传外部/既有包装视频（`oc-studio upload`）

若包装 MP4/WebM 已提前渲染落盘，可随时用 `oc-studio upload`（支持 `.mp4` / `.webm` / `.png` / `.jpg` / `.webp` / `.mp3` / `.wav`，单文件 ≤ 25MB）独立上传：

```bash
oc-studio upload <pid> /home/agent/.openclaude/generated/data-card.mp4 --json
```

### Step 6：编入画布或 `workflowTimeline` 合成验收

拿到包装视频的 `assetId` 与 `blobSha` 后，有两种标准入轨方式：

1. **直接排入结构化 `workflowTimeline`（最快、零画布拓扑改动）**：
   在 `timeline.json` 的 `clips[]` 目标顺位插入一段引用该 `blobSha` 的 `TimelineClip`：
   ```json
   {
     "id": "clip-motion-data-1",
     "blobSha": "<render或upload返回的64位blobSha>",
     "label": "M87 黑洞关键参数卡",
     "inSec": 0,
     "outSec": 4.2,
     "durationSec": 4.5,
     "transition": "fade"
   }
   ```
   随后运行 `oc-studio timeline set <pid> --timeline-file timeline.json --json` + `oc-studio workflow run <pid> --mode single --node <composeNodeId> --wait --download --json`。
2. **作为画布资产节点连入 `compose_cut`（适合需在画布可视化留档的场景）**：
   通过 `oc-studio workflow patch` 新增 `source_asset`（`config: { assetId: "<assetId>", mediaKind: "video", name: "M87 数据卡" }`）连向 `compose_cut.video`，并更新 `compose_cut.config.videoOrder`。

---

## 三、动态包装视觉排版与防打架规范

1. **控制单卡信息熵**：观众在 `3.5s` 内最多能舒适阅读 **1 行主标题（≤14 字）+ 1 行副标题（≤28 字）** 或 **3 组核心数据指标**。字数过多时宁可拆成两张连续卡片，绝不塞满小字。
2. **避让底部烧录字幕区（关键！）**：若该包装卡出现期间仍有旁白口播（L-cut 延续解说）且 `compose_cut` 开启了 `subtitles: "burn"`，底部 `15%–18%` 区域会被 ASS 烧录字幕占用。必须确保包装卡主体内容居中偏上，并在合成后用 `oc-studio extract-frame` 抽检该时间点，确认卡片底部指标未被白字黑边字幕遮挡。
3. **配搭轻量提示音（SFX）提质感**：在 `data_card` 或 `callout_card` 切入时刻（`clipStartSec[i]`），可在 `audioTracks` 叠入一条 `1.0s–1.5s` 的柔和提示音（如 `oc-studio ambient chime --seconds 2` 或低频柔和 `whoosh`，`gain: 0.45`），让视觉卡片弹出更具呼吸感与精致度。
