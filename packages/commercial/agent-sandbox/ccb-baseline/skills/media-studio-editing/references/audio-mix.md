# 多轨精剪：分离原声、逐句换音、音量曲线与对白闪避

先用 `oc-studio inspect <pid> --json`、`oc-studio workflow get <pid> --json` 和 `oc-studio timeline get <pid> --json` 核对项目、合成分支、当前剪辑版本和锁定的素材。只要求建议或试听时不保存。用 `oc-studio analyze <pid> --node <nid> --json` 检查 `probe.hasAudio` 及完整时长，再实听；没有声音的视频不能用作音轨。

## 先定声画关系

- `audioTracks` 的 `durationSec` 是完整源时长，`inSec` / `outSec` 是**素材时间**，`startSec` 是**成片时间**。例如原声从第 2 秒取到第 4 秒，放在成片第 7 秒，实际只播放 7–9 秒。跨切点延续雨声、提前进入下一句对白，直接用独立起点；要随镜头移动则同时给 `clipId` 和 `clipOffsetSec`，负偏移即提前，最早从 0 秒开始。
- 画面和声音可以来自同一个有声视频的同一 `nodeId`、`takeId`，不必重新转码上传。分离时设 `keepVideoAudio:false`，把需要保留的**其他**原声也放入音轨，避免整片原声叠加或误删。Web 时间线中关闭「原片声音」后，选中视频点「提取原声」，在「剪裁与混音」改用途、裁边或复制到播放头。
- 每句对白用稳定的独立 `id` 和 `kind:"voice"`。原声里的台词也可剪成 voice 轨。环境音、拟音用 `sfx`，配乐用 `music`。只有 voice 驱动闪避；持续雨声不会压低配乐。不要把整段有对白的混音当作纯环境轨。无干净分轨时先说明局限，不宣称已分离人声。
- 本项目已试听的单句配音可用 `oc-studio timeline dub <pid> --track line-02 --node <tts节点> --take <配音take> --expected-revision <当前版本> --preview --json` 预演。核对重叠、句尾及口型后，获准再去掉 `--preview` 写入。只换这一句，重置旧素材入出点，保留时间位置、增益曲线和效果。换音后如长度不同，复查淡化、关键帧和字幕，不要重跑画面。

## 结构化混音

以下为两条音轨片段，不是完整时间线。请替换为真实的项目节点及锁定版本，按实听调整参数，保留其余轨道。

```json
[
  {
    "id":"line-02","kind":"voice","label":"电话里的对白",
    "nodeId":"<有声视频节点>","takeId":"<有声视频take>",
    "durationSec":8,"inSec":2,"outSec":4,"startSec":7,"gain":1,
    "fadeInSec":0.03,"fadeOutSec":0.08,
    "effects":[{"type":"highpass","hz":180},{"type":"lowpass","hz":4600},{"type":"compressor","thresholdDb":-18,"ratio":2}]
  },
  {
    "id":"room","kind":"sfx","label":"窗外雨声",
    "nodeId":"<环境音节点>","takeId":"<环境音take>",
    "durationSec":15,"startSec":3,"inSec":1,"outSec":13,"gain":0.6,
    "gainKeyframes":[{"atSec":0,"gainDb":-8},{"atSec":3,"gainDb":0},{"atSec":10,"gainDb":-3}],
    "ducking":true,"duckDb":8,"duck":{"attackMs":30,"releaseMs":480}
  }
]
```

- `gain` 是基础倍率（0–2，1 为原增益），`gainKeyframes` 是额外分贝变化。`atSec` 从该轨裁后起点起算，上例雨声三个点落在成片第 3、6、13 秒。按时间递增，0–600 秒、毫秒精度；增益 −60 至 +12 dB，点间按 dB 线性插值，首尾保持。每轨最多 32 点，项目单次合成最多 512 点。
- `effects` 按数组顺序执行，最多 6 项。只用高通 / 低通（20–20000 Hz）或压缩（阈值 −60 至 0 dB，压缩比 1–20），不填 FFmpeg 表达式。淡入淡出建议 0–5 秒内，避免超过可听片段。
- 在 music 或 sfx 轨显式设 `ducking:true`，同时保证合成节点没有关闭闪避。`duckDb` 为最大衰减 0–30 dB，默认 12，0 关闭；`duck.attackMs` 1–2000，`duck.releaseMs` 10–5000，默认 20 / 400。Web 片段预览近似模拟闪避和音量，效果链及实际动态以合成后实听为准。

## 保存与核验

1. 先核对完整 `clips`、`audioTracks`、`captionTrack`、`revisionId`，设 `audioMode:"manual"`。从自动混音改为手动时先展开并保留所有原轨。执行 `oc-studio timeline set <pid> --timeline-file cut.json --expected-revision <当前版本> --json`；首次无版本才省略版本参数。冲突后先比较，不强写。
2. 若已有外部精剪母版和对应的可编辑清单，使用 `oc-studio master <pid> --master-asset <母版上传ID> --timeline-file cut.json --expected-revision <当前版本> --json` **代替**上述普通保存。剪辑清单中的视频/音轨可用同一项目的 `assetId` 单独引用上传素材，或用节点加版本。母版导入不会重混。不要在没有具体分轨时声称可逐句修改。
3. 回读当前剪辑版本，复核音轨数量、起点、关键帧和锁定素材。需要合成时只跑指定合成节点，听完整对白及切点前后，检查重音、环境声底、音乐恢复、字幕和结尾。不要把技术探针当成审听，也不要覆盖已锁定的成片。
