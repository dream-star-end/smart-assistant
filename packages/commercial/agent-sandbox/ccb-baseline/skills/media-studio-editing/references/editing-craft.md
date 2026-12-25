# 后期精剪工艺手册：去废帧、逐段转场、J/L-Cut 与声画混音

本手册提炼业界开源智能体视频剪辑工程实践（融合 MIT 开源生态方法论：`browser-use/video-use` 的「先审片探针后下剪」闭环、`digitalsamba/claude-code-video-toolkit` 的多帧视觉复核、`kurbaitaev/ghost-editor` 的确定性静音修剪与逐接缝转场模型、以及 `affaan-m/ecc` 的 J/L-cut 声画错位与呼吸节奏控制），直接映射到媒体工坊 `oc-studio analyze`、`workflowTimeline` 与 `compose_cut` 参数。

---

## 一、先审片后下剪：4 类高频废帧识别与确定性裁剪

AI 生成视频与合成语音在原始首尾普遍存在物理瑕疵。未剪除即直接全长硬拼，会导致明显的「PPT 幻灯片停顿感」。下剪前必须通过 `oc-studio analyze` 与首尾抽帧（`oc-studio extract-frame`）定位以下 4 类废帧：

| 废帧类型 | 典型成因与表现 | 诊断方式 | `workflowTimeline` 标准修剪配方 |
|---|---|---|---|
| **1. 起幅冻结帧**<br>（Leading Freeze） | 图生视频（`i2v`）前 `3–6` 帧常保持静止首帧才开始加速运动 | `extract-frame --position first` 对比 `0.25s` 处画面位移 | 将该镜头 `clips[i].inSec` 从 `0` 推进至 **`0.12`–`0.25`**，让切入瞬间即处于运动进行态（Cutting on Action） |
| **2. 尾帧衰减与伪影**<br>（Trailing Decay / Flash） | 生成模型临近指定秒数末尾常出现动作骤停、边缘糊化或末帧黑闪 | `extract-frame --position last --offset-sec 0.02` 与 `0.20` 对比 | 将 `clips[i].outSec` 从原长回退 **`0.10`–`0.25`**（如 `5.0s` 原片取 `outSec: 4.82`） |
| **3. 尾帧接力重复帧**<br>（Relay Duplicate Seam） | 用上镜 `offsetSec: 0.08` 抽帧喂给下镜 `i2v` 首帧，两镜交界存在高度重合画面 | 查看画布边拓扑是否经 `proc_extract_frame` 接力 | 下镜 `clips[i].inSec` 至少设为 **`0.08`–`0.12`**，且 `clips[i].transition` 强制设为 **`"cut"`**（严禁对同构接力帧加溶叠重影） |
| **4. 口播首尾死寂与拖沓气口**<br>（Dead Air & Long Pauses） | TTS 合成音频首尾自带 `0.15s–0.45s` 空白静音，多段顺排会拉垮叙事密度 | `oc-studio analyze <pid> --node <ttsNodeId> --json` 读取 `leadingSilenceSec`、`trailingSilenceSec` 与 `suggestedTrim` | 依据 `suggestedTrim`（默认保留 `0.08s` 自然垫底）设置 `audioTracks[k].inSec` 与 `outSec`，消除死寂同时保留字头辅音完整性 |

> **有效时长硬边界**：裁剪后每段视频片段的净时长 `outSec - inSec` 必须满足 **`0.5s <= 净时长 <= 60s`**（建议叙事短镜净时长控制在 `2.2s–6.5s`，科普核心演示镜 `4.0s–9.0s`）。

---

## 二、逐段转场决策矩阵：硬切（`cut`）vs 溶叠（`fade` / `dissolve`）

在 `workflowTimeline.clips` 数组中，**`clips[i].transition`（`i >= 1`）定义从 `clips[i-1]` 切入 `clips[i]` 的接缝方式**（首段 `clips[0]` 为成片起幅，不产生前向镜头间转场）。切忌全片无脑一刀切全用 `fade`——过度溶叠会削弱视觉冲击力并造成画面发灰重影。

| 镜头衔接关系 | 推荐 `transition` | 推荐 `transitionDurSec` | 剪辑美学与工程依据 |
|---|---|---|---|
| **尾帧接力连续动作**（同一主体连贯运动） | `"cut"` | — | 首尾像素空间连续，硬切配 `inSec: 0.08` 可实现肉眼无痕长镜头感；加 `fade` 反而会出现双影鬼影 |
| **同场景景别递进 / 对话正反打**（全景→特写、A 说→B 听） | `"cut"` | — | 遵循影视轴线与动接动（Match on Action）法则，硬切最干脆利落 |
| **音乐强拍 / 鼓点快剪蒙太奇**（配合 `peakTimestampsSec`） | `"cut"` | — | 切点必须精确落在瞬态能量峰值前沿，溶叠会吞掉节拍瞬态冲击 |
| **跨时空 / 跨场景转换**（实验室切向宇宙深空、白天切夜晚） | `"fade"`（或 `"dissolve"`） | `0.30` – `0.45` | 柔和缓冲大幅度色温与构图跳变，向观众传递时间流逝或章节跨越 |
| **动态包装章节卡进出**（正片 ↔ `title_card` / `data_card`） | 进入 `"fade"`，切出视节奏选 `"fade"` 或 `"cut"` | `0.25` – `0.35` | 章节卡柔和浮现；若卡片带强烈数字定格音效，硬切回正片更具力量感 |
| **情绪舒缓收尾 / 纪录片尾声空镜** | `"fade"` | `0.45` – `0.65` | 放慢视觉呼吸频率，配合配乐自然淡出完成情绪落点 |

### 溶叠时长扣减公式（对齐音轨 `startSec` 必算！）

当相邻镜头采用 `"fade"` / `"dissolve"` 时，FFmpeg `xfade` 会将两段画面交叠 `d = transitionDurSec` 秒（默认 `0.35s`）。因此每个片段在成片时间轴上的真实起点 `clipStartSec[i]` 计算公式为：

```text
clipStartSec[0] = 0
对于 i >= 1:
  prevDur = clips[i - 1].outSec - clips[i - 1].inSec
  overlap = (clips[i].transition === "fade" || clips[i].transition === "dissolve") ? transitionDurSec : 0
  clipStartSec[i] = clipStartSec[i - 1] + prevDur - overlap
```

在手动编排 `audioTracks[].startSec` 做音画对齐或 J/L-cut 时，**必须基于扣减溶叠后的真实 `clipStartSec[i]` 计算**，否则经过 3–4 个溶叠转场后音轨会累积滞后 `1s` 以上！

---

## 三、J-Cut / L-Cut 声画错位与防爆音微淡入淡出

生硬的「画面切、声音同步切」（平切 / Straight Cut）是业余 AI 短片最显著的痕迹。通过将声音切点与画面切点错开 `0.15s–0.60s`，能显著提升成片电影感与叙事流畅度。

### 3.1 J-Cut（未见其画，先闻其声）

- **定义**：下一场/下一镜的旁白字头或场景先导音效，在上一镜画面结束前 **`0.15s–0.45s`** 率先响起。
- **适用场景**：新章节开启、提问引出解答、从空镜切入人物特写、转场拟音（whoosh / riser）引导画面切换。
- **参数设定**：
  - 设第 `i` 镜真实画面切点为 `T = clipStartSec[i]`；
  - 将第 `i` 镜对应的 `voice` 轨设为：`startSec = Math.max(0, T - 0.25)`（提前 `0.25s` 开口），同时配 `inSec: suggestedTrim.inSec`、`fadeInSec: 0.05`；
  - 确保上一句 `voice` 的结束时刻 `prevVoice.startSec + prevEffDur <= startSec - 0.15`，绝不让两段人声叠字抢话！

### 3.2 L-Cut（画面已切，余音延留）

- **定义**：当前口播句子尚未说完（或上一镜尾音余韵未尽）时，画面提前 **`0.25s–0.60s`** 切向下一镜反应画面、细节特写或动态数据卡（`callout_card` / `data_card`）。
- **适用场景**：科普视频讲到关键结论时切出 `HyperFrames` 数据卡片支撑论点、人物陈述观点时切向听众反应或实证画面、情绪台词尾音拖入空镜留白。
- **参数设定**：
  - 保持当前 `voice` 轨完整自然收尾（`outSec: suggestedTrim.outSec`，`fadeOutSec: 0.08`），其声音自然延伸越过 `clipStartSec[i]` 进入下一镜前 `0.3s–0.6s`；
  - 下一镜的 `voice` 轨待上一句收尾并留出 **`0.20s–0.32s`** 呼吸气口后再启动（`nextVoice.startSec = prevEndSec + 0.25`）。

### 3.3 微淡入淡出（Micro-Fades 防截断爆音）

任何经 `inSec` / `outSec` 裁剪的音频波形若在非零振幅处硬截断，扬声器会产生尖锐的瞬态咔哒爆音（Click / Pop）：
- **人声口播轨（`kind: "voice"`）**：固定配置 **`fadeInSec: 0.04`–`0.06`**、**`fadeOutSec: 0.06`–`0.10`**（既彻底消除截断爆音，又绝不吞掉首字辅音与尾字韵母）。
- **动作音效轨（`kind: "sfx"`）**：冲击类瞬态音效（如 `impact`）设 **`fadeInSec: 0.01`–`0.02`** 保留打击头，尾音设 **`fadeOutSec: 0.08`–`0.20`** 自然消散；氛围底噪铺垫设 **`fadeInSec: 0.30`–`0.60`**、**`fadeOutSec: 0.40`–`0.80`**。
- **背景音乐轨（`kind: "music"`）**：首尾设 **`fadeInSec: 0.60`–`1.00`**、**`fadeOutSec: 1.20`–`2.00`**，实现柔和起落。

---

## 四、呼吸节奏修剪与音乐峰值卡点

1. **口播信息密度与气口标准**：
   - 中文科普/商业旁白黄金语速为 **3.8–4.5 字/秒（CPS）**。
   - 段与段之间严禁 `0.00s` 紧贴拼接（听感窒息机械），也忌超过 `0.80s` 的无意义断档（除非配合画面大转场或章节标题卡留白 `1.0s–1.5s`）。常规句间保留 **`0.18s–0.32s`** 呼吸间隙最自然。
2. **基于 `peakTimestampsSec` 的确定性音乐卡点**：
   - 对配乐节点或原曲资产运行 `oc-studio analyze <pid> --node <musicNodeId> --buckets 160 --json`，读取按时间升序排列的局部能量峰值 `peakTimestampsSec`（重拍/鼓点时刻）。
   - 人类视听感知对画面滞后于鼓点极度敏感，而对画面略微抢先高度宽容：将镜头硬切点 `clipStartSec[i]` 对齐到目标鼓点峰值 `peakSec` 的 **`-0.04s` 至 `0.00s`**（提前 1 帧或正拍切入），卡点爽感最强。

---

## 五、`keepVideoAudio` 原生环境音与多层混音电平金字塔

`omni-1.2-flash` 与 `veo-lite` 生成的视频往往自带与画面动作高度同步的脚步声、水流声、机械运转声或环境空间感。合理保留原片音轨能大幅增强沉浸真实感，但处理不当会掩盖口播或引发内存爆仓：

1. **底层防 OOM 保障**：`compose_cut` 在开启 `keepVideoAudio: true` 时，已针对含音轨片段采用独立 `-vn` 纯音频解码流并按成片实际 `clipStartSec[i]` 对齐混音，不再与 `xfade` 视频帧缓冲争抢内存，多镜 1080p 长片亦可稳定合成。
2. **四层混音电平金字塔（终端统一经 `loudnorm` 归一至 `-16 LUFS` / `-1.5 dBTP`）**：

| 声音层级 | 角色定位 | 推荐增益参数 | 协同规则 |
|---|---|---|---|
| **L1 主干人声** (`voice`) | 叙事第一优先级，字字清晰 | `gain: 1.0`（`0 dB` 基准） | 绝不允许任何背景层盖过人声中频（1kHz–4kHz） |
| **L2 点睛拟音** (`sfx`) | 转场提示音、卡片弹出音、关键动作重音 | `gain: 0.5`–`0.8`（约 `-6` 至 `-2 dB`） | 尽量嵌入人声句间气口或转场接缝处，避免与重音字撞车 |
| **L3 情绪配乐** (`music`) | 贯穿全片的情绪底色 | 基础 `-8 dB` + **`ducking: true`** | 人声发声期间侧链压缩自动再压低 `12 dB`，句间与片尾平顺回升 |
| **L4 原片环境音** (`keepVideoAudio`) | 画面空间呼吸感与物理临场感 | `clipAudioGainDb: -18`（口播密集 `-22`~`-18`；纯纪实无口播 `-12`~`-8`） | 先用 `analyze` 核实原片音轨无杂音乱语；若生成视频自带胡言乱语伪人声，必须保持 `keepVideoAudio: false`（或在对应 `clips[i]` 设 `volume: 0`） |
