# HyperFrames 可编程动态包装指南（`oc-studio motion` · Apache 2.0）

**优先按内容自由定制**，不要把多镜叙事做成一排内置卡片。先锁本版经核实的文字、单位和配音时码；用统一视点、尺度、主体和方向串联动作。上一镜的终态应成为下一镜的起点，转场让观众看懂变化。对照结果宜同屏保留足够阅读时间。

---

## 一、开源许可与安全合规硬红线（必守）

1. **严守 Apache 2.0 / MIT 许可边界**：
   - 平台官方唯一选型为 **`HyperFrames`**（`heygen-com/hyperframes`，**Apache-2.0 许可**），底层采用标准 HTML5 / CSS3 与确定性时间轴驱动渲染。
   - **绝对禁止安装、引入、脚手架生成或推荐 AGPL-3.0 传染性许可组件及 Remotion（`remotion` / `@remotion/*`）**。即便用户口头提到“用代码做动画卡片”，也一律路由至 Apache 2.0 的 `oc-studio motion`（`HyperFrames`）完成。
2. **中文字体与离线自包含确定性**：
   - 容器渲染严禁外链不可靠的境外 WebFont CDN（防止无外网或超时退化为方框豆腐块 `□□□`）。
   - 优先用本地 CJK 字体栈：`Noto Sans CJK SC, PingFang SC, Microsoft YaHei, sans-serif`。实看数字、小数点、单位和标点，字体栈不保证实际安装。
3. **XSS 转义与路径安全**：
   - 外部文案按文本处理，写入 HTML/JS 前正确转义，严禁将未转义外部文本直接拼接为可执行代码，输出目录严禁包含 `..` 路径穿越。

---

## 二、`oc-studio motion` 六步端到端标准流水线

### Step 1：渲染环境探活（`preflight`）

动手生成包装前先探活，零猜测确认容器内无头渲染四件套状态：

```bash
oc-studio motion preflight --json
```

- 检查项：`node` 运行时、无头浏览器（`google-chrome` / `chromium`）、`ffmpeg` 编码器、以及 `hyperframes`（本地或 `npx`）可用性。
- 若返回 `ready: false`（或在 `render` 时报 `STUDIO_MOTION_DEPS_MISSING`），读取返回的 `missing` 与 `guidance` 字段如实说明，切勿强行盲装非白名单软件或切换 AGPL 工具。

### Step 2：定制工程（`scaffold` 可选）

单独建只含本次素材的自包含目录，入口 `index.html`。按时间轴驱动可定位到任意秒的动效；声明尺寸、时长、帧率，核局部动画不超过镜长。避免依赖外链、墙钟或随机序列；排队工程不用符号链接，输出放工程外。已有自定义工程不跑 `scaffold` 覆写入口。

`oc-studio motion scaffold` 会在目标目录一键生成符合 HyperFrames 规范的 `index.html`（含 `data-composition-id`、`data-width`、`data-height`、`data-duration`、`data-fps` 声明与确定性时间轴动画）与 `hyperframes.json` 清单：

```bash
# 可选示例：多维核心指标数据卡（支持多组 --metric k=v）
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

从工程父目录执行 `oc-studio motion check ./motion-data --snapshots --json`；已有本地工具时也可在工程目录用 `hyperframes lint`、`hyperframes check --snapshots` 定位问题。校验输出不是审片。用 `oc-studio motion render ./motion-data --quality draft --json` 实看草稿，核起止帧、字形、关键变化和转场；`looks` 可用于中间检查。预览只给实际生成的文件并标注草稿。

### Step 4：渲染与恢复

短任务可同步 `oc-studio motion render ./motion-data --quality delivery --project <pid> --json`；长任务用本地队列，不叠加 `--wait`：

```bash
oc-studio motion render ./motion-data --queue --quality delivery --project <pid> --json
oc-studio motion status <jobId> --json
# 仅 interrupted、canResume=true 且原工程未变时：
oc-studio motion resume <jobId> --json
```

- 保留真实 `jobId`。同目录、工程内容、参数和 `--take`（默认 1）复用回执（`reused:true`）；仅用户明确要另做一版才用 `--queue --take 2`。通常省略 `--out`；排队指定时须是 `generated/` 直属、后缀匹配且未占用的新文件。
- `elapsedSec` 含排队时间；`queued`、`running`、`uploading` 不代表完成。`succeeded` 后核 `outputAvailable:true` 和 `outputPath`；带 `--project` 时核 `projectId`、`assetId`、`blobSha`，不要再上传。动效完成不等于入轨或全片合成完成。
- `failed` 查 `code`，`interrupted` 先查 `canResume`。上传失败或中断可能已有本地成品甚至已入库；核文件及项目素材，不能据超时盲目换 take、重渲或重传。

### Step 5：单独上传外部/既有包装视频（`oc-studio upload`）

仅确认本地成品尚未入库时用 `oc-studio upload`（取 `asset.id` 与 `asset.blobSha`；支持 `.mp4` / `.webm` / `.png` / `.jpg` / `.webp` / `.mp3` / `.wav`，视频单文件 ≤ 128 MiB，其它 ≤ 25 MiB）独立上传：

```bash
oc-studio upload <pid> /home/agent/.openclaude/generated/data-card.mp4 --json
```

### Step 6：编入画布或 `workflowTimeline` 合成验收

先读 `timeline get` 及分支，按实测时长和剪辑点插入；保留完整原视频轨、音轨、字幕和版本。仅靠连线不能覆盖手工轨。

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
   版本保护保存与单跑合成见 `timeline-and-qa.md` §3，注意重算后续绝对时码。
2. **作为画布资产节点连入 `compose_cut`（适合需在画布可视化留档的场景）**：
   通过 `workflow patch` 新增 `source_asset`（`config: { assetId: "<项目素材UUID>", mediaKind: "video", name: "M87 数据卡" }`）。分配一个小写节点 UUID，复用于 `id`、边的 `sourceNodeId` 和 `videoOrder`；`targetNodeId` 是现有合成 UUID，两端端口均为 `video`。回读核素材与顺序，不用 `replace`。

---

## 三、动态包装视觉排版与防打架规范

1. **控制单卡信息熵**：观众在 `3.5s` 内最多能舒适阅读 **1 行主标题（≤14 字）+ 1 行副标题（≤28 字）** 或 **3 组核心数据指标**。字数过多时宁可拆成两张连续卡片，绝不塞满小字。
2. **避让底部烧录字幕区（关键！）**：若该包装卡出现期间仍有旁白口播（L-cut 延续解说）且 `compose_cut` 开启了 `subtitles: "burn"`，底部 `15%–18%` 区域会被 ASS 烧录字幕占用。必须确保包装卡主体内容居中偏上，并在合成后用 `oc-studio extract-frame` 抽检该时间点，确认卡片底部指标未被白字黑边字幕遮挡。
3. **配搭轻量提示音（SFX）提质感**：在 `data_card` 或 `callout_card` 切入时刻（`clipStartSec[i]`），可在 `audioTracks` 叠入一条 `1.0s–1.5s` 的柔和提示音（如 `oc-studio ambient chime --seconds 2` 或低频柔和 `whoosh`，`gain: 0.45`），让视觉卡片弹出更具呼吸感与精致度。
