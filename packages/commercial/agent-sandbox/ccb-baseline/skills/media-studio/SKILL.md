---
name: media-studio
description: Drive the Clarvy Media Studio end-to-end from any conversation via the built-in `oc-studio` CLI — create/manage projects, edit & run DAG workflows, generate images/videos/TTS/dual-speaker dialogue/original music/SFX/ambient audio, clone voices, extract STT subtitles, upscale 1080p/4K, export composed videos, and render live-synced Intelligent UI cards (`studio_project_card` + 6 studio cards). Use when the user asks for multi-shot video production, Media Studio workflows, voiceover/dialogue/BGM/SFX/subtitles, or wants conversation outputs synced to the visual Media Studio canvas.
priority: 5
---

# Media Studio 媒体工坊技能 (`oc-studio`)

在任意普通对话或媒体导演会话中，使用平台内置 CLI `oc-studio` 直接调用**媒体工坊全能力**（DAG 节点工作流、多模型生图/生视频、多通道配音、双人对话、原创配乐、曲库检索、音效/环境音、音色设计/克隆、字幕识别 STT、超分增强、多轨合成导出），所有改动实时同步到可视化画布与时间轴。

## OpenAI Sound（本人订阅，按需选用）

先看 `oc-studio status --json` 的 `creative.sound`。存在时可用 `sfx "关门声" --seconds 2`、`ambient rain --seconds 8`（1–15 秒）和 `music "轻快木管" --seconds 20`（原创纯器乐）；若 `voice:true` 再支持 `tts "欢迎来到媒体工坊" --voice auto`（合成音色 auto/female/male，长旁白分段）。以上命令均需加前缀 `oc-studio` 和参数 `--channel sound --wait --download`，指定现有项目加 `--project <pid>`。配乐和旁白时长可选 1–60 秒。文字发送给 OpenAI，消耗本人订阅额度，结果按工坊预算规则入项目。不可用时告知用户，不替换服务、不自动重试。不要提交克隆 ID、仿声或歌词。

## 何时使用

| 用户诉求 | 推荐命令 |
|---|---|
| 查看工坊开通状态、可用模型通道、内置模板与节点类型 | `oc-studio status --json` |
| 列出 / 新建 / 查看 / 更新 / 删除工坊项目 | `oc-studio projects` / `oc-studio create --title "..." --template <id>` / `oc-studio inspect <pid>` |
| 查看 / 编排 / 套模板 / 运行 DAG 工作流 / 采纳版本 | `oc-studio workflow get\|patch\|apply-template\|run\|select-take ...` |
| 单步生图 / 参考图编辑（缺 `--project` 自动建项） | `oc-studio image "<prompt>" [--ref a.png] --wait --download` |
| 单步视频（文生/首帧/首尾帧/多参考图） | `oc-studio video "<prompt>" [--image start.png --end-frame end.png] [--ref r.png] --duration 5 --wait --download` |
| AI 配音（Gemini / OpenAI / Edge / MiniMax） | `oc-studio tts "<台词>" --channel gemini --voice Kore --wait --download` |
| 双人对话（Gemini `A:` / `B:`） | `oc-studio dialogue "A: 你好\nB: 欢迎来到从简" --voice Kore --voice2 Puck --wait --download` |
| AI 原创配乐（Flow Music / Lyria） | `oc-studio music "温暖治愈的电影钢琴配乐" --bpm 96 --wait --download` |
| 曲库检索与绑定背景音乐 | `oc-studio music-search --text "lofi"` / `oc-studio music-use <pid> <trackId>` |
| AI 音效（ElevenLabs）/ 免费本地环境音 | `oc-studio sfx "镜头切镜轻响" --seconds 3 --wait --download` / `oc-studio ambient rain --seconds 8 --wait --download` |
| MiniMax 音色设计 / 声音复刻 | `oc-studio voice-create --mode design --name "解说男声" --prompt "..." --preview-text "..." --wait` |
| 字幕时间轴识别（Gemini STT）/ 1080p·4K 超分 | `oc-studio stt --file audio.mp3 --wait` / `oc-studio upscale --project <pid> --source-id <id> --scale 4k --wait --download` |
| 音轨放置到时间轴 / 导出成片 / 下载产物 | `oc-studio place <pid> <assetId>` / `oc-studio export <pid> --resolution 1080p --wait --download` / `oc-studio download <sha>` |

## 核心工作流与输出规范

1. **先探活再动手**：不确定当前账号开通了哪些通道/模板时，先跑 `oc-studio status --json`；若返回 `enabled: false`，如实告知用户媒体工坊未开通，不要重试或编造结果。
2. **机器可读输出**：所有子命令支持 `--json`，便于拿到真实的 `projectId`、`nodeId`、`takeId`、`assetId`、`blobSha`、`downloads[].path` 填入下方智能 UI 卡片。
3. **成品文件交付**：加 `--download`（或运行 `oc-studio download <sha>`）会将产物落盘到 `/home/agent/.openclaude/generated/studio-<sha12>.<ext>` 并校验 SHA-256。回复用户时直接附**裸绝对路径**（禁止使用 `![]()` 语法）。
4. **长任务等待**：提交后可用 `--wait` 或 `oc-studio wait <pid> [--node <nid>] [--asset <aid>] --download` 长轮询，绝不把「已提交」写成「已完成」。

## 智能 UI 交互卡片（6+1 联动契约）

在普通对话中输出 ```` ```ui ```` JSON 块时，传入从 `oc-studio --json` 获取的真实 `projectId`（兼容别名 `project_id`），前端会自动直连 `/api/studio/*` 实时联动并显示「在工坊打开 ↗」按钮：

1. **轻量成果总览卡（推荐交付默认）**：`studio_project_card`（别名 `studio_media_card` / `studio_result`）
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
2. **既有 6 类专业工坊卡**（均支持可选 `projectId` 字段直连画布）：
   - `studio_workflow_patch` — 展示待确认/已应用的工作流节点与连线变更
   - `studio_node_inspector` — 单节点参数、上游输入与状态检视
   - `studio_take_compare` — 多版本/多模型候选对比与一键采纳
   - `studio_storyboard_pro` — 专业分镜脚本表（景别/运镜/台词/时长）
   - `studio_run_console` — 实时执行队列、节点进度与失败诊断
   - `studio_asset_picker` — 项目素材/曲库/音色挑选卡

## 工具调用纪律

- 只使用 `oc-studio` CLI（鉴权、账本、配额、Blob 校验和画布推送全由平台网关托管）；严禁自行拼 `curl` / Python 请求直调 `/internal/v3/studio/*` 或上游媒体 API。
- 卡片里的 `projectId`、`nodeId`、`takeId`、`blobSha`、积分用量必须来自本轮 `oc-studio` 真实返回，绝不编造。
- 涉及多镜高积分批量生成或声音复刻授权（`--consent`）前，先向用户说明预计消耗与授权要求。
