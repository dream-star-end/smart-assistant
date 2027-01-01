# 结构化时间轴契约（`WorkflowTimeline`）与原生音画/抽帧 QA 清单

先核用户范围、合成分支、版本和真实素材，再剪辑。只看建议时不改画布。技术探针、视听审片和用户验收分别记录。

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

1. **`probe.durationSec`**：一切 `inSec` / `outSec` 严禁超出 `[0, probe.durationSec]`，避免越界造成末尾缺失。
2. **`probe.hasAudio`**：开启 `compose_cut.config.keepVideoAudio: true` 前，先核对哪些视频镜头 `hasAudio === true` 以及 `audio.peaks` 是否存在异常爆音。
3. **`suggestedTrim.{inSec, outSec}`**：算法已在静音边界外侧预留默认 `0.08s` 安全缓冲（防切掉字头字尾），可直接作为口播音轨 `audioTracks[k].inSec` / `outSec` 的高可靠初值。
4. **`speechSegments`**：揭示段内自然停顿位置（如上例 `2.95s–3.22s` 为句中 `0.27s` 换气口），可用于把动态标注卡（`callout_card`）精准卡在下半句起头 `3.22s` 切入。
5. **`peakTimestampsSec`**：最多 16 个局部能量峰值，仅用于定位候选重音；不是鼓点、节拍或听过旋律的证明。

---

## 二、`WorkflowTimeline` 完整 JSON 结构与字段契约

通过 `oc-studio timeline get <pid> --json` 读取、编辑后通过 `oc-studio timeline set <pid> --timeline-file timeline.json --json` 写回。

**版本保护**：`timeline get` 同时返回 `timeline` 与 `cutHistory[]`（版本、可选合成节点、时间和标签）。`timeline set` 仅传嵌套的完整 `timeline`，不是整个返回对象。保留原 revisionId 或带 `--expected-revision <当前版本UUID>`，二者不能冲突。恢复只用 `oc-studio timeline restore <pid> --revision <历史版本UUID> --expected-revision <当前版本UUID> --json`。用户没有选定历史版本、或基线已经变化时，不猜、不替用户确认。保存、重压、复核分别核对回执。

### 2.1 顶层结构（`WorkflowTimeline`）

| 字段 | 类型 | 必填 | 契约说明 |
|---|---|---|---|
| `revisionId` | UUID | 有版本时保留 | 当前剪辑基线，禁止臆造或覆盖冲突 |
| `clipMode` / `audioMode` | `auto` 或 `manual` | 可选 | 逐镜转场设 clipMode:manual；清空用对应 manual 与空数组，避免回灌。无视频片段不能合成 |
| `exportMode` | `timeline` | 可选 | 时间轴分辨率和字幕模式优先 |
| `keepVideoAudio` | boolean | 可选 | 是否保留片段自带音轨，清空外加音轨不等于静音 |
| `composeNodeId` | `string`（UUID） | 推荐 | 绑定的目标 `compose_cut` 节点完整 UUID（画布存在 `compose_cut` 时填入其真实 `id`） |
| `clips` | `TimelineClip[]` | 是 | 视频主轨道片段序列（最多 40 段；非空时 `compose_cut` 严格按此顺序、入出点与逐段转场合成） |
| `audioTracks` | `TimelineAudioTrack[]` | 是 | 多轨音频编排列表（人声/配乐/音效，最多 60 条；非空时按各轨 `startSec` 与裁剪/淡入淡出参数混音） |
| `captionTrack` | `{cues, style?}` | 可选 | 显式提供完整手工字幕替代自动字幕，见 §2.5 |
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
| `transition` | `"cut"` \| `"fade"` \| `"dissolve"` | 推荐 | `clipMode:"manual"` 时，第 2 段起指定进入该段的接缝。叠化默认 0.35s，按最短有效片段限幅；微裁另计，见 `editing-craft.md` §2 |
| `volume` | `number`（`0`..`2`） | 可选 | 不可依赖此字段单镜静音；核 `keepVideoAudio`、`clipAudioGainDb` 和实际混音 |

### 2.3 音频轨道项（`TimelineAudioTrack`）

| 字段 | 类型 | 必填 | 契约与底层合成行为 |
|---|---|---|---|
| `id` | `string` | 是 | 音轨项唯一标识（如 `"vo-1"`、`"sfx-chime-1"`、`"bgm-main"`） |
| `kind` | `"voice"` \| `"music"` \| `"sfx"` | 是 | 音轨类别：`"voice"` 参与主干人声并触发配乐侧链闪避；`"music"` 作背景配乐轨；`"sfx"` 作音效轨 |
| `nodeId` | `string`（UUID） | 推荐 | 绑定的画布音频节点 UUID（`gen_tts` / `gen_music` / `source_music` / `gen_sfx` / `source_asset`），或提取有声视频节点的原声 |
| `takeId` | `string`（UUID） | 可选 | 指定音频 Take UUID，优先于 nodeId；保存时可能自动钉住当前 Take |
| `label` | `string` | 是 | 音轨说明标签（如 `"镜1 口播"`） |
| `startSec` | `number`（`>= 0`） | 是 | 成片绝对起点；存在有效 `clipId` 和 `clipOffsetSec` 时按镜头起点加偏移优先 |
| `inSec` | `number`（`>= 0`） | 可选 | 源音频裁剪起点（秒），配合 `analyze` 的 `suggestedTrim.inSec` 切除首部死寂（底层执行 `atrim` + `asetpts`） |
| `outSec` | `number`（`> inSec`） | 可选 | 源音频裁剪终点（秒），切除尾部静音或多余气口 |
| `durationSec` | `number`（`>= 0.1`） | 是 | 源音频总时长（秒）；当配置 `fadeOutSec` 时，引擎按 `effDur = (outSec - (inSec ?? 0)) || durationSec` 精确计算淡出起点 |
| `gain` | `number` | 是 | 线性增益倍率（`1.0` = `0 dB` 标准人声；音效常用 `0.5`–`0.8`；配乐常用 `0.35`–`0.5`） |
| `ducking` | `boolean` | 可选 | 配乐或环境声轨开启人声侧链闪避；只有 `voice` 轨触发 |
| `duckDb`、`duck` | 数字、对象 | 可选 | 闪避深度、启动和恢复时间，见 [多轨精剪](audio-mix.md) |
| `gainKeyframes` | 数组 | 可选 | 相对本轨裁后起点的分贝关键帧；每轨最多 32 点 |
| `effects` | 数组 | 可选 | 高通、低通、压缩，顺序处理，每轨最多 6 项 |
| `muted` | `boolean` | 可选 | 设为 `true` 时临时静音该轨而不删除配置 |
| `fadeInSec` | `number`（`0`..`5`） | 推荐 | 音频首部淡入秒数（人声防爆音推荐 `0.04`–`0.06`；配乐推荐 `0.8`） |
| `fadeOutSec` | `number`（`0`..`5`） | 推荐 | 音频尾部淡出秒数（人声防爆音推荐 `0.06`–`0.10`；配乐推荐 `1.5`） |

### 2.4 只换配乐，不重做成片素材

1. `workflow get` 核对目标分支、音乐入边和已选版本，`timeline get` 核对基线。试听新曲，测可用时长，不用文件名或 BPM 猜旋律。需要新音乐时只单跑该节点；已成功的可用素材直接复用。曲库用真实 `trackId` 的 `source_music`，上传音频用 `source_asset`，不能把资产 UUID 填成节点 UUID。
2. **已有音轨编排**：完整保留 `clips`、人声、音效、字幕、原声开关和导出设置。只换目标 `kind:"music"` 的 `nodeId` 与匹配的新 `takeId`（新源无 Take 则移除该轨旧 `takeId`）；更新实测 `durationSec`，核原入出点、淡出和闪避。不要同时保留两条可听音乐，后者可能按普通音频混入。
3. **纯自动接线**：若 `audioTracks` 为空且非手工清空，用 `workflow patch`：仅用 `deleteEdgeIds` 解绑旧音乐入边，并用 `upsertEdges` 连新 `gen_music` 或 `source_music` 到同一合成的 `audio`，不删旧节点。上传音频要按配乐处理时应编排完整音轨并设 `kind:"music"`。仅写一条音乐会取代自动人声和音效；切换手工前先还原所有需保留的轨道及落点。旧音乐已混在原片又无分轨时，先说明限制，不直接关掉对白。
4. 只合成目标分支。对照原版核画面、口播、字幕和片长未变，实听新曲确实替换、无双重音乐、无断尾、无压人声。别把 `music-use` 的项目绑定当成时间轴已改。

### 2.5 只改字幕

有真实时码才编辑。自动字幕走 `proc_stt.cues`；需手工改字、分句或样式时在完整 `timeline` 内提供全轨 `captionTrack`，不是只提交修改的一句。示例片段：

```json
{
  "captionTrack": {
    "cues": [
      {"startSec": 0.2, "endSec": 2.4, "text": "同一把尺，换一个尺度。"},
      {"startSec": 2.5, "endSec": 4.9, "text": "注意刻度旁的单位。"}
    ],
    "style": {"sizePct": 5, "position": "bottom", "outline": 2}
  }
}
```

1–400 条，每条 1–200 字符；按**成片绝对秒数**升序，百分之一秒精度下起点早于终点，不重叠、不越界；依原声断句，数字与单位、专名、短语不要拆散。移除手工轨才恢复自动字幕，不传空数组。可选样式：字号 `sizePct` 为画高百分比 3–8、位置 `top` 或 `bottom`、描边 `outline` 0–6。烧录用 `burn`；外挂 `srt` 不承载烧录样式。保存后核读回值，重压或导出复看遮挡与节奏。项目保存不等于已写回外部字幕文件；不改字幕时原轨原样保留。

---

## 三、完整精剪 JSON 范例（混合 `cut`/`fade` + 动态包装卡 + J/L-Cut）

以下示例展示：片头 `3.0s` HyperFrames 标题卡（`0.0s–3.0s`）→ `0.35s` 溶叠切入镜头 1（真实起点 `2.65s`，净长 `4.60s`，至 `7.25s`；口播采用 **J-cut** 在 `2.45s` 提前 `0.20s` 开口，并采用 **L-cut** 延续至 `7.55s`）→ 硬切进入镜头 2（起点 `7.25s`，按已识别接力自动微裁 0.08s、无其他微裁计算，预期总长 `12.05s`）：

```json
{
  "composeNodeId": "<真实compose_cut节点UUID>",
  "clipMode": "manual",
  "audioMode": "manual",
  "exportMode": "timeline",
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
      "inSec": 0,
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

以下演示已有版本：保留未修改字段，只提交 `timeline` 对象。第一步保存用旧版本，第二步必须改用保存回执 `timeline.revisionId`。首次还没有版本才省略第一步的版本参数。`workflow run --expected-revision` 只支持 `single --node` 单个合成，不能与 `dirty` 混用。

```bash
oc-studio timeline set <pid> --timeline-file timeline.json --expected-revision <保存前版本UUID> --json
oc-studio workflow run <pid> --mode single --node <真实compose_cut节点UUID> --expected-revision <保存返回版本UUID> --operation-id <本次UUID> --wait --download --json
```

---

### 3.1 交付和定稿分开

「已合成」不等于「用户已选定」。审片后，用户可在成片预览选择「设为定稿」；仅支持已保存且与当前合成分支、修订、成功版本对应的成片。定稿保留当时的原片和可选外挂字幕，继续剪辑不会把定稿替换成别的版本。要取定稿时以项目 `settings.finalDelivery` 的版本、文件摘要及实际下载为准，不能拿最新片或后期另行上传的素材冒充。更换定稿前先核对用户选中的具体版本。

## 四、交付前原生音画验收与 5 点抽帧精查清单

核对本版分支、修订、下载 SHA 与时长后再看画面、听音轨。记录「时间码 → 实见/实听证据 → 受影响的镜头或轨 → 最小修复」。获准返修只改该范围；复核新文件及前后接缝，未覆盖部分不宣称通过。`extract-frame` 会写画布，纯审片用现有素材和只读分析。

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

获准制作时对当前 `compose_cut` 节点按实际切点运行 `oc-studio extract-frame` 落盘并用图像读取工具逐张目视核查：

```bash
# 1) 片头起幅/标题卡稳定帧
oc-studio extract-frame <pid> --video-node <cutId> --position timestamp --time-sec 1.2 --download --json
# 2) 第一处转场完成后 0.15s
oc-studio extract-frame <pid> --video-node <cutId> --position timestamp --time-sec 3.15 --download --json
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
6. **时长闭环**：以实测为准，比对扣除实际微裁、叠化后的预期时长及用户硬约束；文件落盘 `/home/agent/.openclaude/generated/studio-<sha12>.mp4` 且校验非空后，再附裸绝对路径与真实 `studio_project_card` 交付。

### 4.4 短剧跨镜复核与局部返修

1. 用 `oc-studio inspect <pid> --json` 核实目标合成节点的 `outputData.takeId/blobSha/revisionId` 与目标成片相符，再读该版 `outputData.clipMap` 和 `finalAvReview`。不要用当前时间线推测旧片切点。AI 精剪已启用终审时，`finalAvReview.continuity[]` 是本次检查发现的**候选疑点**；直接合成不会自动加审。没有记录不表示无问题或已看全片。
2. 按 §4.1 实看本版。先核首尾、每处接缝与同角色重现，再核角色身份和年龄阶段、服装发型、道具与空间、动作方向和视线、表情与声线、漏词/重复/抢话。叙事需要的年龄变化、闪回、画外音、反打不可当作穿帮。核对剧本后逐字实听；只有可见说话者且听到同期对白时才判断口型疑点。稀疏抽帧无法证明连续动作或精确同步。
3. 在成片页点「定位疑点」和「对照第 … 镜」，或对同一 `source_ref` 按 `startSec/endSec` 复看，再围绕 `compare.atSec` 前后各 1.5 秒另开窗口（裁到实际片长内）。疑似口型问题加密帧率，记录实看实听的范围，未覆盖就标待核。「复核此处」只写导演草稿，不会改片。无结构化报告时也按「本版成片秒数 → 对照镜秒数 → 实证 → 最小修复」提交观察。
4. 获准后以 `clipId` 锁定本次出现；`number` 从 1 开始，`atSec` 是成片秒数，`sourceSec` 是画面素材时间，不是音轨时间或裁切指令。重复素材不得按 `nodeId` 替换全部出现位置。叠化区同时含两镜，先看两侧，不自动改其中一镜。优先改一条字幕、对白落点或指定片段的已有候选；仅在允许重拍时单跑该镜。按 §三保留其他轨道和锁、校验版本、只重压目标合成。最后复看该段、对照镜和相邻接缝，旧版结论不沿用到新文件。
