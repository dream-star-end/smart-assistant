# 外部精剪回写与母版定稿

仅在用户要求留存/继续编辑外部成片或制作流程要求沉淀工程时执行。已有可用工程先读取，不重复导入。外部影片不会冒充工坊重渲染或已审片；须核对成片、预览和剪辑清单属于同一版。

1. `oc-studio inspect <项目UUID> --json` 和 `oc-studio timeline get <项目UUID> --json`：核对素材、节点、人工锁、活动剪辑版本和项目定稿。仅空闲的 draft/done 项目可导入。
2. 复用已上传的原片与混音。缺失的逐个 `oc-studio upload <项目UUID> <文件> --json`，取 `asset.id`。项目 MP4/WebM 最大 128 MiB，图像和音频仍为 25 MiB。CLI 和网关按原始视频字节流传输，核对 SHA；上传中断请先 inspect 核对，不盲传第二份。
3. 准备完整时间线对象（不是 timeline get 整个响应）。画面与声音可用 `nodeId` 加推荐的确切 `takeId`，或用本项目上传的 `assetId`，不可只填路径/URL。片段的 `durationSec` 是完整素材时长，`inSec/outSec` 是源素材时间，字幕和音轨 `startSec` 是成片绝对时间。示例（所有 ID 请替换）：

```json
{
  "clips":[{"id":"c1","nodeId":"镜头节点UUID","takeId":"镜头版本UUID","durationSec":8,"inSec":0.5,"outSec":7.5,"transition":"cut"}],
  "audioTracks":[{"id":"a1","assetId":"混音素材UUID","kind":"voice","startSec":0,"durationSec":7,"gain":1}],
  "keepVideoAudio":false,
  "captionTrack":{"cues":[{"startSec":1.1,"endSec":2.4,"text":"回家吃面。"}]},
  "resolution":"vertical","subtitles":"burn","editSummary":"外部精剪 · 首版"
}
```

4. `oc-studio master <项目UUID> --timeline-file edit.json --master-asset <MP4素材UUID> --preview-asset <可选的另一份MP4素材UUID> --expected-revision <当前剪辑版本UUID> --json`。首次没有版本时省略 expected-revision；也可保留时间线对象里的 revisionId。此命令新建独立合成分支、保存可恢复的剪辑及外部成片，不调用生成或重渲染。默认不改变定稿。明确授权定稿时才加 `--pin`；更换旧定稿同时传 `--previous-take <旧定稿takeId>`。版本冲突整笔回滚，先核差异。超时先读项目确认，不可重交。
5. 检查返回的 `composeNodeId`、`timeline.revisionId`、`master.takeId/blobSha/previewSha`；若要求锁定，再查 `project.settings.finalDelivery`。审片、下载与交付以母版 SHA 为准，不以预览代替。未记录的外部滤镜、复杂变速、动态包装等不会从视频逆向还原；需要复现时将已处理片段分段导入，另留源工程。后续只重剪/重渲染指定分支，旧定稿不随时间线自动更换。
