---
name: media-studio
description: Drive Clarvy Media Studio end-to-end via `oc-studio` CLI — model selection, parameter contracts, DAG orchestration, image/video/TTS/dialogue/music/SFX/ambient/voice-cloning/STT/upscale/export, and live-synced Intelligent UI cards (`studio_project_card` + 6 studio cards). Use for multi-shot video production, Media Studio workflows, voiceover/BGM/SFX/subtitles, or canvas-synced outputs.
priority: 5
---

# Media Studio 媒体工坊技能 (`oc-studio`)

通过内置 CLI `oc-studio` 驱动媒体工坊全能力（DAG 工作流、生图/生视频、多通道配音、双人对话、原创配乐、曲库、音效/环境音、定制音色、字幕 STT、超分与 0 积分导出），改动实时同步画布与时间轴。

## 一、渐进式参考手册导航（按需加载）

本文件为总纲速查；涉及深度提示词、音色性格、JSON 模板或排障时，用 `skill_view("media-studio", subfile="references/<file>")`（或 `oc-memory skill-view media-studio --subfile references/<file>`）按需加载：

| 专题手册 | 何时必读 | 核心内容 |
|---|---|---|
| `references/models-image.md` | 商业海报、精准中文排版、角色锚定、局部改图 | `gpt-image-2` vs `nano3`、`t2i`/`i2i`/`edit` 连线与六段式简报 |
| `references/models-video.md` | 多镜视频、首尾帧过渡、尾帧接力、运镜与音画 | `omni-1.2-flash`/`veo-lite`/`muse-video` 边界、双锁两步法与运镜词表 |
| `references/models-audio-music.md` | 选声线、口播时长对齐、双人对话、原创配乐/音效 | 5 通道 TTS 与官方音色表、CJK 计费、`<#x#>`、`A:`/`B:`、中频避让与 `ambient` |
| `references/workflows-and-director.md` | 多节点 DAG 编排、精剪参数、局部返修、UI 卡片 | 14 类节点端口禁连、6 大蓝图、`compose_cut` 参数与 6+1 卡片选型 |

---

## 二、全局模型快选决策表

开拍前必跑 `oc-studio status --json`，**只从 `ready` 通道选型并成对填写精确 `provider` / `model` ID**（禁填展示名；指定通道离线/未开通如实告知，严禁静默换通道）。

| 模态 | 精确 ID（`provider`/`model` 或 `channel`） | 积分单价 | 核心硬约束 | 最佳场景 |
|---|---|---|---|---|
| **图像** | `gpt-image` / `gpt-image-2` | 50 积分/张 | ≤4 图；`16:9`/`9:16`/`1:1`；`t2i`/`i2i`/`edit` | 精准中英文海报、信息图/UI、严苛品牌色、语义精修 |
| **图像** | `flow-image` / `nano3` | 10 积分/张 | ≤7 图；`16:9`/`9:16`/`1:1`；`t2i`/`i2i`/`edit` | 批量分镜首帧、角色锚点复用、风格探索、低扰动改图 |
| **视频** | `flow-video` / `omni-1.2-flash`（默认） | 30 积分/s（11–15s 封顶 600） | `16:9`/`9:16`；整数 **3–15s**（尾帧 **≤10s**）；≤6 图；首尾帧禁混 `image_ref` | 8–15s 长镜、精确卡口播秒数、原生多角色对白、4–6 图 `r2v` |
| **视频** | `flow-video` / `veo-lite` | 上限 100 积分/条 | `16:9`/`9:16`；**仅 4/6/8s**（`r2v` 固定 8s）；≤3 图；禁混 `image_ref` | 分镜试拍、6–8s 电影质感空镜/B-roll、海报微动效、首尾帧揭示 |
| **视频** | `muse-video` / `muse-video` | 50 积分/条（按实例） | ~10s；`16:9`/`9:16`/`1:1`；≤4 图；**无尾帧**；独有同源 `video.extend` | 在线时的 ~10s 叙事镜、快照无缝续拍、1:1 方形视频 |
| **配音** | MiniMax `minimax` / `speech-2.8-turbo`（精修 `speech-2.8-hd`） | 200 / 350 积分/万计费字符（汉字=2，最低 1） | 建议 ≤3,000 字；无 24h 共享池限次；`<#x#>` 停顿与 2.8 语气标签 | **中文长口播与批量分镜首选**（商业广告定稿升 `hd`） |
| **配音/对话** | Gemini `gemini` / `gemini-3.8-flash-tts` 或 `dialogue` | 10 积分/次 | 单人 ≤3,200 字；双人 ≤2,000 字（半角 `A:`/`B:` 且 `voice!==voice2`）；24h 共享池 10 单元 | **双人播客/访谈唯一原生通道**、强表演台词、双语短旁白 |
| **配音** | OpenAI `openai` / `gpt-4o-mini-tts` | 10 积分/次 | ≤3,200 字；自然语言 `style`；首选 `marin`/`cedar`；同属 24h 共享池 | **英文旁白、出海广告与科技专有名词解说** |
| **订阅音频** | OpenAI Sound `sound`（仅点名时用） | 本人订阅 + 10 积分记账 | 需 `creative.sound` 就绪；配音用 `soundVoice`（`auto`/`female`/`male`，≤600 字、1–60s，禁传 `voiceId`/`speed`/克隆）；配乐纯器乐 1–60s；音效/环境音 1–15s | 用户点名本人 Sound 订阅时的定长旁白/纯器乐/音效 |
| **配音** | Edge `edge`（仅开通且点名时用） | 10 积分/次 | ≤2,000 字；3 款固定音色，无情绪/语速控制 | 用户点名 Edge 的朴素说明文朗读 |
| **配乐** | Flow Music `flow-music` / `lyria-3.5`（`api`） | 20 积分/次 | `bpm` 40–220；禁传 `seconds`；`instrumental: true` 禁传 `lyrics` | 原创电影感配乐（口播垫乐必写中频避让 + 纯器乐） |
| **配乐** | 曲库 `source_music`（`music-catalog`/`music-mine`） | **0 积分** | 版权已核验、时长已知 | 预算敏感、原创通道未开或需稳定长背景乐首选 |
| **音效/底噪** | ElevenLabs `sfx` / 本地 `ambient` | 10 积分 / **0 积分** | `sfx` ≤400 字、1–15s；本地 `ambient` 仅 `rain`/`wind`/`sea`/`chime`/`impact` | 单一转场/拟音用 `sfx`；环境底噪优先 **0 积分本地 `ambient`** |

---

## 三、6 类高频任务最短 DAG 拓扑决策树

先判交付物，只建最短链；已有素材复用同 `assetId` 的 `source_asset`（不填 `blobSha`）：

1. **① 仅静图 / 海报 / 草稿（禁建视频链）**：`source_prompt → gen_image(t2i)`；改图 `source_asset(第1条原图)[+参考图] → gen_image(edit)`。
2. **② 单图 → 4K 动态大片**：推镜先图超分 `gen_image → proc_upscale(4k) → gen_video(i2v) → compose_cut(1080p)`；真 4K 视频直出则先视频后超分 `image → gen_video(i2v) → proc_upscale(4k)` 直接下载。
3. **③ 跨镜角色连贯 & 尾帧接力**：`nano3` 出定妆锚点；**身份+构图双锁**先 `gen_image(i2i)` 出首帧再单接 `gen_video.image`（禁混 `image_ref`）。连续动作接力用 0 积分 `proc_extract_frame(last, offsetSec=0.08)` → 下镜 `gen_video.image`（只写增量动作）→ `compose_cut(seamTrimSec=0.08, grade="film")`；超 3–4 镜用定妆锚点经 `i2i` 重校准首帧防劣化。独立切镜保持 `seamTrimSec=0`。
4. **④ 口播 / 双人对话 + 字幕（先声后画）**：先跑 `gen_tts`（或 `dialogue` → `source_asset`）与 0 积分 `proc_stt` 取实测时长与 `cues`，再按实测时长（或中文 ~4 字/秒 + 0.4s 留白）定每镜 `durationSec`；`audio → compose_cut.audio`、`proc_stt.cues → compose_cut.cues` + 配乐 + `ducking: true`（-12dB 闪避）。
5. **⑤ A/B 盲测择优（0 积分止损）**：`source_prompt → [模型A, 模型B]（各显式指定 provider+model）→ compare_select(0积分) → 下游`。**先仅跑上游候选**，用户确认 `selectedSlot` 后再拍下游视频。
6. **⑥ 局部返修与变体导出**：`workflow get` 锁原 `nodeId` → 原位 `patch` → `run --mode dirty` 复用成果；单镜抽卡用 `--mode single` + `select-take`（0 积分切换）；仅换画幅/字幕跑 **0 积分 `export`**。

---

## 四、导演核心守则与高频踩坑速防

- **探活与模型红线**：先跑 `oc-studio status --json`（`enabled: false` 如实告知）。图像新建严禁选已下线/保留 ID（`nano-pro`/`nano2`/`imagen4`/`muse-image`）。通道离线/未开通绝不暗换付费接口。
- **Flow 视频硬校验**：`image`/`image_end` 与 `image_ref` **绝对互斥**；`veo-lite` 必改默认 `--duration 5` 为 `4`/`6`/`8`；`omni-1.2-flash` 带尾帧 `≤10s`；Flow 视频画幅仅 `16:9`/`9:16`；非循环镜头禁首尾同图（真循环顶层写 `"sameFrameLoop": true`，禁放 `config` 内）。
- **OpenAI Sound 边界**：仅 `creative.sound` 就绪且用户点名时传 `--channel sound`（配音还需 `voice: true`，DAG 写 `soundVoice` 禁 `voiceId`/`speed`，多段锁 `female`/`male` 禁 `auto`，禁仿声/克隆/歌词）；不可用如实告知、不替换、不重试。
- **字幕与质检红线**：字幕唯一源为 `proc_stt.cues`，**严禁接 `qa_inspect.cues`**；质检后下游只接 `qa_inspect.video` 透传端口禁双接原片。
- **真实性与预算授权**：未抽帧/转写/读元数据绝不声称看过听过或编造卡点；指定原曲缺音频先索取授权文件。多镜高耗或定制音色（`voice-create` 990 积分，`clone` 必经本人确认授权并传 `--consent`）前先估积分。
- **调用边界**：只用 `oc-studio` CLI，严禁直调平台内部接口或上游媒体 API。

---

## 五、`oc-studio` 命令速查与交付规范

| 诉求 | 命令（均支持 `--json`，耗时任务加 `--wait --download`） |
|---|---|
| 探活 / 项目 | `oc-studio status --json` / `projects` / `create --title "..." --aspect 16:9 [--template <id>]` / `inspect <pid>` / `update` / `delete` |
| DAG 工作流 | `oc-studio workflow get\|patch\|apply-template\|run\|select-take <pid> ...`（`patch` 用 `--patch-json`/`--patch-file`；`run --mode dirty\|single\|downstream`） |
| 生图 / 视频 / 抽帧 | `oc-studio image "<p>" [--provider ... --model ... --ref a.png]` / `video "<p>" [--image s.png --end-frame e.png] [--ref r.png] --duration 6` / `extract-frame <pid> --video-node <nid> --position last --offset-sec 0.08` |
| 配音 / 对话 / 音色 | `oc-studio tts "<词>" --channel minimax\|gemini\|openai\|sound\|edge [--voice ...]` / `dialogue "A: ...\nB: ..." --voice Kore --voice2 Puck` / `voice-create --mode design\|clone --name "..." [--consent]` |
| 配乐 / 曲库 / 音效 | `oc-studio music "<p>" --bpm 92` / `music-search --text "lofi" --vocals false` / `music-use <pid> <trackId>` / `sfx "<p>" --seconds 3` / `ambient rain --seconds 8` |
| 字幕 / 超分 / 导出 | `oc-studio stt --project <pid> --source-id <aid>` / `upscale --project <pid> --source-id <id> --scale 4k` / `place <pid> <aid> --offset-sec 0.5` / `export <pid> --resolution 1080p\|vertical --subtitles burn\|srt` / `download <sha>` / `wait <pid>` |

**交付规范**：`--download`（或 `download <sha>`）落盘至 `/home/agent/.openclaude/generated/studio-<sha12>.<ext>` 并校验 SHA-256。回复附**裸绝对路径**（禁 `/tmp`、禁 `![]()`）；耗时任务须 `--wait`/`wait` 拿终态再交付，绝不把「已提交」说成「已完成」。

---

## 六、智能 UI 交互卡片（6+1 联动契约）

输出 ```` ```ui ```` 合法 JSON 并填 `oc-studio --json` 返回的真实 `projectId`（兼容 `project_id`）、完整 UUID 与 64 位 `blobSha`（绝不编造），前端直连画布并显示「在工坊打开 ↗」：

1. **轻量成果总览卡（默认交付）**：`studio_project_card`（别名 `studio_media_card`/`studio_result`）
   ```json
   {
     "type": "studio_project_card",
     "title": "极光短片 · 初剪交付",
     "subtitle": "16:9 · 15s · 已同步到媒体工坊画布",
     "projectId": "<真实 projectId>",
     "status": "done",
     "aspect": "16:9",
     "durationSec": 15,
     "shotCount": 3,
     "nodeCount": 6,
     "creditsUsed": 180,
     "summary": "已完成 3 镜画面与配音，可直接在工坊精剪或一键导出。",
     "outputs": [
       {"kind": "video", "label": "最终成片", "blobSha": "<64位sha>", "takeId": "<takeId>", "nodeId": "<nodeId>", "model": "omni-1.2-flash", "durationSec": 15, "resolution": "1080p"}
     ],
     "actions": ["open_canvas", "open_timeline", "export", "run_dirty"]
   }
   ```
2. **6 类专业工坊卡**（均支持 `projectId`；已写画布后禁重复发建节点卡）：
   - `studio_workflow_patch` — 预览/确认非标准 DAG 拓扑变更与估算积分
   - `studio_storyboard_pro` — 前期分镜表（展开固定先首帧再视频；纯 `t2v`/已有原图/静图改用 `studio_workflow_patch`）
   - `studio_node_inspector` — 单节点调参（需已有真实 `nodeId`）
   - `studio_take_compare` — 同节点多 Take 候选并排择优（需 ≥2 真实 `takeId`）
   - `studio_run_console` — 开拍确认或队列进度（填全部真实 `nodeIds`）
   - `studio_asset_picker` — 曲库/音色/素材挑选与端口绑定
