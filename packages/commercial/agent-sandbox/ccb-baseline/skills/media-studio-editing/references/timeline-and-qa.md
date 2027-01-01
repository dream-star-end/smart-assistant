# 结构化时间轴契约（`WorkflowTimeline`）与原生音画/抽帧 QA 清单

本手册提供媒体工坊 `workflowTimeline` 的精确 JSON 字段契约、`oc-studio analyze` 返回结构判读指南、完整后期精剪 CLI 闭环示例，以及成片交付前必跑的「波形量化 + 原生视频看片听音 + 5 点抽帧精查/兜底」QA 验收清单。

---

## 一、`oc-studio analyze` 声画探针输出契约与判读

对画布任意视频/音频节点或已上传资产运行 `oc-studio analyze`：

```bash
oc-studio analyze <project_id> --node <node_id> --buckets 120 --json
# 或直接按 64 位 blobSha 分析（如刚通过 oc-studio upload 上传的片段）：
oc-studio analyze <project_id> --blob-sha <64位sha> --buckets 120 --json
```

### 返回 JSON 结构说明

```json
{
  "projectId": "0195f3e0-xxxx-7xxx-xxxx-xxxxxxxxxxxx",
  "blobSha": "a1b2c3d4...",
  "probe": {
    "durationSec": 6.04,
    "width": 1920,
    "height": 1080,
    "fps": 24,
    "hasVideo": true,
    "hasAudio": true
  },
  "audio": {
    "durationSec": 6.04,
    "bucketSec": 0.0503,
    "peaks": [0.002, 0.004, 0.31, 0.78, "..."],
    "leadingSilenceSec": 0.28,
    "trailingSilenceSec": 0.34,
    "speechSegments": [
      { "startSec": 0.28, "endSec": 2.95, "peak": 0.86 },
      { "startSec": 3.22, "endSec": 5.70, "peak": 0.81 }
    ],
    "peakTimestampsSec": [0.42, 1.85, 3.35, 4.90],
    "suggestedTrimInSec": 0.20,
    "suggestedTrimOutSec": 5.78
  },
  "suggestedTrim": {
    "inSec": 0.20,
    "outSec": 5.78
  }
}
```

### 剪辑师判读要诀

1. **`probe.durationSec`**：一切 `inSec` / `outSec` 严禁超出 `[0, probe.durationSec]`，否则合成校验会直接拒绝。
2. **`probe.hasAudio`**：开启 `compose_cut.config.keepVideoAudio: true` 前，先核对哪些视频镜头 `hasAudio === true` 以及 `audio.peaks` 是否存在异常爆音。
3. **`suggestedTrim.{inSec, outSec}`**：算法已在静音边界外侧预留默认 `0.08s` 安全缓冲（防切掉字头字尾），可直接作为口播音轨 `audioTracks[k].inSec` / `outSec` 的高可靠初值。
4. **`speechSegments`**：揭示段内自然停顿位置（如上例 `2.95s–3.22s` 为句中 `0.27s` 换气口），可用于把动态标注卡（`callout_card`）精准卡在下半句起头 `3.22s` 切入。
5. **`peakTimestampsSec`**：最多 16 个按时间升序排列的局部能量峰值时刻，对配乐轨运行后可直接作为快剪镜头的鼓点对齐坐标。

---

## 二、`WorkflowTimeline` 完整 JSON 结构与字段契约

通过 `oc-studio timeline get <pid> --json` 读取、编辑后通过 `oc-studio timeline set <pid> --timeline-file timeline.json --json` 写回。

**版本保护**：`timeline get` 同时返回 `timeline` 与 `cutHistory[]`（版本、可选合成节点、时间和标签）。`timeline set` 仅传嵌套的完整 `timeline`，不是整个返回对象。保留原 revisionId 或带 `--expected-revision <当前版本UUID>`，二者不能冲突。恢复只用 `oc-studio timeline restore <pid> --revision <历史版本UUID> --expected-revision <当前版本UUID> --json`。用户没有选定历史版本、或基线已经变化时，不猜、不替用户确认。保存、重压、复核分别核对回执。

### 2.1 顶层结构（`WorkflowTimeline`）

| 字段 | 类型 | 必填 | 契约说明 |
|---|---|---|---|
| `revisionId` | UUID | 有版本时保留 | 当前剪辑基线，禁止臆造或覆盖冲突 |
| `clipMode` / `audioMode` | `auto` 或 `manual` | 可选 | 明确移除全部片段/音轨时使用对应 manual 与空数组，避免回灌上游 |
| `exportMode` | `timeline` | 可选 | 时间轴分辨率和字幕模式优先 |
| `keepVideoAudio` | boolean | 可选 | 是否保留片段自带音轨，清空外加音轨不等于静音 |
| `composeNodeId` | `string`（UUID） | 推荐 | 绑定的目标 `compose_cut` 节点完整 UUID（画布存在 `compose_cut` 时填入其真实 `id`） |
| `clips` | `TimelineClip[]` | 是 | 视频主轨道片段序列（最多 40 段；非空时 `compose_cut` 严格按此顺序、入出点与逐段转场合成） |
| `audioTracks` | `TimelineAudioTrack[]` | 是 | 多轨音频编排列表（人声/配乐/音效，最多 60 条；非空时按各轨 `startSec` 与裁剪/淡入淡出参数混音） |
| `subtitles` | `"burn"` \| `"srt"` \| `"none"` | 是 | `"burn"` 硬烧录自适应短句 ASS 字幕；`"srt"` 生成独立外挂字幕；`"none"` 无字幕 |
| `resolution` | `"1080p"` \| `"720p"` \| `"vertical"` | 是 | 输出规格（`16:9` 项目选 `"1080p"` 得 `1920×1080`，选 `"vertical"` 得 `1080×1920`） |

### 2.2 视频片段项（`TimelineClip`）

| 字段 | 类型 | 必填 | 契约与底层合成行为 |
|---|---|---|---|
| `id` | `string` | 是 | 时间轴片段唯一标识（如 `"clip-1"`、`"clip-card-intro"`） |
| `nodeId` | `string`（UUID） | 二选一 | 来源画布视频节点 UUID（如 `gen_video`、`qa_inspect`、`proc_upscale` 节点 ID） |
| `takeId` | `string`（UUID） | 可选 | 指定该节点的特定候选 Take UUID（缺省取节点的 `activeTakeId`） |
| `blobSha` | `string`（64 位 hex） | 二选一 | 直接绑定项目内已存在的视频资产 SHA-256（如 `oc-studio motion render --project <pid>` 或 `upload` 返回的 `blobSha`） |
| `label` | `string` | 是 | 人类可读镜头标签（如 `"01 黑洞远景"`） |
| `inSec` | `number`（`>= 0`） | 是 | 源视频裁剪入点（秒），用于切除起幅冻结帧或接力重复首帧（如 `0.15` 或 `0.08`） |
| `outSec` | `number`（`> inSec`） | 是 | 源视频裁剪出点（秒），必须满足 `0.5 <= outSec - inSec <= 60` 且不超过源片真实时长 |
| `durationSec` | `number` | 是 | 源视频原始总时长（秒，取自 `analyze` 的 `probe.durationSec`） |
| `transition` | `"cut"` \| `"fade"` \| `"dissolve"` | 推荐 | **逐段转场控制**：在 `clips[i]`（`i >= 1`）上设置表示 `clips[i-1] → clips[i]` 的接缝方式。`"cut"` 为硬切；`"fade"` / `"dissolve"` 为平滑叠化（叠化时长取 `compose_cut.config.transitionDurSec`，默认 `0.35s`）。注意：若 `compose_cut.config.transition` 被显式锁死为 `"cut"` 或 `"fade"` 会覆盖时间轴，**混排逐段转场时请保持 `compose_cut.config.transition` 为默认 `"auto"`（或不显式锁死）** |
| `volume` | `number`（`0`..`2`） | 可选 | 单片段原声相对音量系数（设 `0` 可单独静音某一段含杂音的原片音频） |

### 2.3 音频轨道项（`TimelineAudioTrack`）

| 字段 | 类型 | 必填 | 契约与底层合成行为 |
|---|---|---|---|
| `id` | `string` | 是 | 音轨项唯一标识（如 `"vo-1"`、`"sfx-chime-1"`、`"bgm-main"`） |
| `kind` | `"voice"` \| `"music"` \| `"sfx"` | 是 | 音轨类别：`"voice"` 参与主干人声并触发配乐侧链闪避；`"music"` 作背景配乐轨；`"sfx"` 作音效轨 |
| `nodeId` | `string`（UUID） | 推荐 | 绑定的画布音频节点 UUID（`gen_tts` / `gen_music` / `source_music` / `gen_sfx` / `source_asset`） |
| `takeId` | `string`（UUID） | 可选 | 指定音频节点的特定 Take UUID |
| `label` | `string` | 是 | 音轨说明标签（如 `"镜1 口播"`） |
| `startSec` | `number`（`>= 0`） | 是 | 该音轨在**最终成片时间轴**上的绝对起始秒数（J-cut 提前或 L-cut 延后均通过精调此值实现） |
| `inSec` | `number`（`>= 0`） | 可选 | 源音频裁剪起点（秒），配合 `analyze` 的 `suggestedTrim.inSec` 切除首部死寂（底层执行 `atrim` + `asetpts`） |
| `outSec` | `number`（`> inSec`） | 可选 | 源音频裁剪终点（秒），切除尾部静音或多余气口 |
| `durationSec` | `number`（`>= 0.1`） | 是 | 源音频总时长（秒）；当配置 `fadeOutSec` 时，引擎按 `effDur = (outSec - (inSec ?? 0)) || durationSec` 精确计算淡出起点 |
| `gain` | `number` | 是 | 线性增益倍率（`1.0` = `0 dB` 标准人声；音效常用 `0.5`–`0.8`；配乐常用 `0.35`–`0.5`） |
| `ducking` | `boolean` | 可选 | 配乐轨开启人声侧链闪避（建议 `true`） |
| `muted` | `boolean` | 可选 | 设为 `true` 时临时静音该轨而不删除配置 |
| `fadeInSec` | `number`（`0`..`5`） | 推荐 | 音频首部淡入秒数（人声防爆音推荐 `0.04`–`0.06`；配乐推荐 `0.8`） |
| `fadeOutSec` | `number`（`0`..`5`） | 推荐 | 音频尾部淡出秒数（人声防爆音推荐 `0.06`–`0.10`；配乐推荐 `1.5`） |

---

## 三、完整精剪 JSON 范例（混合 `cut`/`fade` + 动态包装卡 + J/L-Cut）

以下示例展示：片头 `3.0s` HyperFrames 标题卡（`0.0s–3.0s`）→ `0.35s` 溶叠切入镜头 1（真实起点 `2.65s`，净长 `4.60s`，至 `7.25s`；口播采用 **J-cut** 在 `2.45s` 提前 `0.20s` 开口，并采用 **L-cut** 延续至 `7.55s`）→ 硬切（`cut`）接力进入镜头 2（真实起点 `7.25s`，`inSec: 0.08` 裁去接力重复帧）：

```json
{
  "composeNodeId": "<真实compose_cut节点UUID>",
  "resolution": "1080p",
  "subtitles": "burn",
  "clips": [
    {
      "id": "clip-intro-card",
      "blobSha": "<64位HyperFrames标题卡blobSha>",
      "label": "片头标题卡",
      "inSec": 0,
      "outSec": 3.0,
      "durationSec": 3.2
    },
    {
      "id": "clip-shot-1",
      "nodeId": "<镜头1视频节点UUID>",
      "label": "镜头 01 · 视界远景",
      "inSec": 0.16,
      "outSec": 4.76,
      "durationSec": 5.0,
      "transition": "fade"
    },
    {
      "id": "clip-shot-2",
      "nodeId": "<镜头2接力视频节点UUID>",
      "label": "镜头 02 · 吸积盘推镜",
      "inSec": 0.08,
      "outSec": 4.88,
      "durationSec": 5.0,
      "transition": "cut"
    }
  ],
  "audioTracks": [
    {
      "id": "vo-shot-1",
      "kind": "voice",
      "nodeId": "<配音1节点UUID>",
      "label": "镜1 口播（J-cut 提前0.2s + L-cut 延后0.3s）",
      "startSec": 2.45,
      "inSec": 0.18,
      "outSec": 5.28,
      "durationSec": 5.5,
      "gain": 1.0,
      "fadeInSec": 0.05,
      "fadeOutSec": 0.08
    },
    {
      "id": "vo-shot-2",
      "kind": "voice",
      "nodeId": "<配音2节点UUID>",
      "label": "镜2 口播（留0.25s呼吸气口）",
      "startSec": 7.80,
      "inSec": 0.15,
      "outSec": 4.10,
      "durationSec": 4.3,
      "gain": 1.0,
      "fadeInSec": 0.05,
      "fadeOutSec": 0.08
    },
    {
      "id": "bgm-1",
      "kind": "music",
      "nodeId": "<配乐节点UUID>",
      "label": "深空环境配乐",
      "startSec": 0,
      "durationSec": 20.0,
      "gain": 0.4,
      "ducking": true,
      "fadeInSec": 0.8,
      "fadeOutSec": 1.5
    }
  ]
}
```

提交并单点触发合成：

```bash
oc-studio timeline set <pid> --timeline-file timeline.json --json
oc-studio workflow run <pid> --mode single --node <真实compose_cut节点UUID> --wait --download --json
```

---

## 四、交付前原生音画验收与 5 点抽帧精查清单

合成成功后，**严禁不看片听音直接盲交 MP4**。首选「`oc-studio analyze`（波形量化）+ 原生视频审片（看画面+听音轨）」双保险闭环，再用 5 点 `oc-studio extract-frame` 精查单帧排版细节或作为无原生视频工具通道的兜底方案：

### 4.1 首选：原生视频看片听音审片

1. **Codex 通道（含 `video_understanding`）**：
   - 只用当前附件或当前项目的目标版本。已下载的本版成片不重复取；否则调 `oc-studio review-input <pid> --node <nid> --json` 或 `oc-studio review-input <pid> --asset <aid> --json`。核对目标与 `sha`，`reviewed:false` 仅表示文件就绪。对本地 MP4/WebM，按 `nextTool.arguments.path` 调用一次 `video_understanding.get_metadata`，读取 `duration_seconds`、`has_audio`、`source_ref`；已有本轮上传的 `sediment://file_…` 指针则按工具约定直接用该指针。
   - 调用 `video_understanding.video_view`，原样复用同一版本的 `source_ref`。有音轨且当前模型能接收音频时请求 `modalities=["frames","audio"]`，否则只请求 `["frames"]`。无音轨与有轨但未听是两种情况；不能用字幕替代听感判断。
   - 长片用秒数 `start`（含）、`end`（不含）分窗，每窗不超过实测片长；分页时把 `next_cursor` 作为 `cursor`，同页组的源、时窗、采样率和模态保持不变。先稀疏看全局，转场、口型或疑似断音处另开跨接缝窗口，适当提高 `fps` 复核。只报告实际覆盖范围和成功返回的模态，缺页或仅抽样不算整片通过。
   - 访谈高光按 `proc_stt` 原句时间码结合实听与 `analyze` 切点定位，保留上下文和句首句尾；成片重新取当前版本的引用，复看接缝和字幕位置。审片失败不重渲、不擅自转入其他付费通道。
2. **Antigravity / Gemini 通道**：先跑 `oc-studio review-copy <原片路径> --json`，仅对返回的 `reviewPath` 使用 `read_file`（`VideoOptions`，`ContentLayers: ["frames", "audio"]`）实看画面与听音轨。不要把多段视频或大原片塞入同一会话；副本生成失败或上下文很长时改用 `oc-studio analyze` + 多点抽帧。若复核中断，交付本轮合成成功的原片并说明未完成的检查，禁止重生成或声称已验收。
3. **原生听音必查四项（纯抽帧无法替代）**：
   - **J/L-cut 抢拍**：下一句口播或先导音是否过早撞上上一句尾字，或画面切镜与气口错拍；
   - **口播吞字**：`audioTracks[].inSec`/`outSec` 裁剪是否切掉字头声母或尾音韵母；
   - **截断爆音（click/pop）**：入出点及切镜处有无波形突变咔哒声（补 `fadeInSec: 0.04–0.08`、`fadeOutSec: 0.05–0.10`）；
   - **BGM 压人声**：配乐增益与侧链 `ducking` 是否自然，人声清晰度是否始终压过 BGM 与原片环境声。

### 4.2 精查单帧细节 / 无原生视频工具兜底（5 点抽帧）

对 `compose_cut` 节点按以下时间坐标运行 `oc-studio extract-frame` 落盘并用图像读取工具逐张目视核查：

```bash
# 1) 片头起幅/标题卡稳定帧
oc-studio extract-frame <pid> --video-node <cutId> --position timestamp --time-sec 1.2 --download --json
# 2) 第一处转场完成瞬间（接缝后 +0.15s）
oc-studio extract-frame <pid> --video-node <cutId> --position timestamp --time-sec 2.80 --download --json
# 3) 接力硬切处（接缝后 +0.10s）
oc-studio extract-frame <pid> --video-node <cutId> --position timestamp --time-sec 7.35 --download --json
# 4) 口播字幕或数据包装卡同屏峰值帧
oc-studio extract-frame <pid> --video-node <cutId> --position middle --download --json
# 5) 片尾收束帧（距结尾 0.15s）
oc-studio extract-frame <pid> --video-node <cutId> --position last --offset-sec 0.15 --download --json
```

### 4.3 6 项一票否决质检项

1. **零黑闪与零残影**：片头首帧与片尾末帧画面饱满清晰，无未裁净的黑屏帧或撕裂伪影。
2. **零中文豆腐块与裁切溢出**：`HyperFrames` 包装卡片与烧录 ASS 字幕中英文、标点、数字显示完整，四周距画幅边缘保有 `>= 8%` 安全边距。
3. **零包装与字幕叠字打架**：L-cut 口播延续进入 `data_card` / `callout_card` 期间，底部白色黑边字幕未遮挡卡片底部指标或副标题（若遮挡，调高卡片内边距或微调 `startSec` 错开）。
4. **接缝顺滑与跨镜影调一致**：接力硬切点无重复帧跳顿，多镜色温反差经 `compose_cut.config.grade`（如 `"film"`）统一，无刺眼曝光断层。
5. **原生音画同步与听感洁净**：无 J/L-cut 抢拍、口播吞字、入出点爆音或 BGM 压人声，多段口播气口顺畅。
6. **时长与响度闭环**：`compose_cut` 输出 `durationMs` 与预期扣减溶叠后的总时长误差 `< 0.2s`，文件落盘 `/home/agent/.openclaude/generated/studio-<sha12>.mp4` 且校验非空后，再附裸绝对路径与真实 `studio_project_card` 交付。
