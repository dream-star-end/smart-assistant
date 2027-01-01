# 媒体工坊视频模型深度选型与导演手册（`models-video`）

CLI 补丁中的 `<..._uuid>` 必须替换：已有节点从 `workflow get` 核对真实 ID；新节点各生成一次小写 UUID，同名端点复用。先核输入节点已就绪，详见 `workflows-and-director.md` §1.3。

---

## 一、模型全景对比矩阵

> **选型总铁律**：开拍前先看 `oc-studio status --json` 中各视频通道的实时状态，只从 `ready` 通道按镜头画面、时长与音画表现最优原则选型（媒体工坊不设项目积分预算与次数配额限制）；**`flow-video` / `omni-1.2-flash` 为所有时长（3–15 秒，含 3–8 秒短镜与 8–15 秒长镜）的默认首选主力模型**（画质、物理真实感、提示词遵循度与跨镜一致性全面最优），**`flow-video` / `veo-lite`（仅 4/6/8 秒）明确降级为次选，仅当用户显式点名或在 `compare_select` 多模型 A/B 对比分支中使用，严禁将其作为短镜默认模型**。`config.provider` 与 `config.model` 必须填精确 ID（禁填展示名）。用户或项目已指定模型但遇通道离线或未开通时，**必须如实说明原因并询问用户，严禁静默暗换模型**。

| 维度 | `flow-video` / `omni-1.2-flash`（**全时长默认主力**） | `flow-video` / `veo-lite`（次选：仅显式指定或对比分支） | `muse-video` / `muse-video` |
|---|---|---|---|
| **展示名与选型定位** | Gemini Omni 1.2 Flash (Flow)（**3–15s 全时长默认首选主力**） | Veo 3.1 Lite (Flow)（**次选/仅点名或 `compare_select` 对比**） | Muse 视频（Muse 通道在线时选用） |
| **时长范围与步长** | **3–15 秒**连续整数（步长 `1s`，缺省 `5s`） | **仅 `4`、`6`、`8` 秒**（步长 `2s`，缺省 `6s`；非步长在校验层报 400，底层兜底向上取整至下一偶数档） | **原生固定 ~10 秒**（时长由通道决定，无秒数旋钮；DAG `durationSec` 保持默认 `5` 即可过校验） |
| **`maxEndFrameSec`** | **≤ 10 秒**（接 `image_end` 时仅限 `3–10s`） | **≤ 8 秒**（接 `image_end` 支持 `4/6/8s`） | **不支持尾帧**（接 `image_end` 直接报 400） |
| **`maxSources` 上限** | **6 张**（单图 ≤ 10 MiB，PNG/JPG/WebP） | **3 张**（单图 ≤ 10 MiB，PNG/JPG/WebP） | **4 张**（单图 ≤ 10 MiB，PNG/JPG/WebP） |
| **支持画幅 (`aspect`)** | 仅 `16:9`、`9:16`（传 `1:1` 报 400） | 仅 `16:9`、`9:16`（传 `1:1` 报 400） | `16:9`、`9:16`、**`1:1`**（唯一支持方形视频） |
| **底层 `ops` 与模式** | `video.from_text` (`t2v`)、`video.from_image` (`i2v` 首帧 / 首尾帧 / `r2v` 多参考图) | `video.from_text` (`t2v`)、`video.from_image` (`i2v` 首帧 / 首尾帧 / `r2v` ≤3 图参考) | `video.from_text` (`t2v`)、`video.from_image` (`i2v` 首帧/源图)、**`video.extend`** |
| **原生音轨表现** | 48kHz 立体声同步：多人对白唇形同步（Multi-speaker lip sync）、SFX 与环境音极强 | 48kHz 同步音画：环境音、物理动作 SFX 与单句短对白自然 | 以画面叙事为主；口播/配乐/音效推荐走工坊 `gen_tts`/`gen_music`/`gen_sfx` 混音 |
| **核心强项** | 画质、物理真实感、提示词遵循度与跨镜一致性全面最优；3–15s 连续秒级控长、最多 6 图锁多角色+产品+场景、原生多人对白口型同步强 | 浅景深光学质感与物理动作音效；4/6/8s 首尾帧过渡 | 全工坊唯一原生 `video.extend` 快照潜空间续作、~10s 大动态自然叙事、支持 `1:1` |
| **明显短板** | 首尾帧与 `image_ref` 硬互斥；带尾帧限 ≤10s；12–15s 超长单镜若塞入过多动作易发生注意力衰减与漂移 | 步长锁死 4/6/8s（不能卡 5s/7s/10s+）；最多 3 图；`r2v` 上游仅跑 8s；无延长模式；综合一致性弱于 Omni | 需账号已开通且桥接在线；不支持尾帧 `image_end`；无法指定 3–6s 短切镜 |
| **最佳适用场景** | **所有 3–15s 短镜/中长镜默认首选**（海报微动效、空镜、首尾帧过渡、双人对白、精确匹配旁白时长、4–6 图复杂多锚点 `r2v`） | **仅当用户显式点名 `veo-lite`**，或在 `compare_select` 多模型 A/B 对比分支中作为对照候选时使用 | 已开通 Muse 时的 ~10s 核心叙事镜、基于同源 `snapshotId` 的 `video.extend` 无缝长镜、1:1 社媒视频 |

---

## 二、分模型深度指南

### 1. `flow-video` / `omni-1.2-flash`（Gemini Omni 1.2 Flash · 全时长默认主力）

- **全时长默认主力定位与 3–15s 三档位决策**：
  - **3–5s（快切微动档）**：开场吸睛快切、微表情反应、静态海报/产品图微动效均默认直选 `omni-1.2-flash`（勿降级 `veo-lite`）。单镜只允许 **1 个微小物理变化**（如眼神微抬、咖啡热气升腾），零拖沓废帧。
  - **6–10s（黄金标准档）**：兼顾完整“起势 → 动作 → 落幅”与稳定画面张力的核心区间；也是**双人对白**与**首尾帧受控过渡（`maxEndFrameSec: 10` 硬上限）**的最长可用区间。
  - **12–15s（一镜到底长镜档）**：适用于需要**不切镜连续空间调度**（如跟拍人物穿过走廊推门而入）的长镜头。**切记**：15 秒连续动作直接用 `omni-1.2-flash` 跑 15s，不要强拆成两段 7–8s 制造接缝；因长程注意力随时间递增易发散，Prompt **必须写时间戳分段**（如 `[00:00-00:05] ... [00:05-00:10] ... [00:10-00:15] ...`）。若 15s 镜头同时要求精确锁定结尾画面，因尾帧上限 10s，须拆为 `10s 首尾帧 + 5s 尾帧抽帧接力`。
- **6 图锚点（`maxSources: 6`）黄金配比**：
  - 在 `r2v`（`image_ref`）模式下最多可喂入 6 张参考图，推荐配比：**主角正/侧半身定妆（2 张）+ 配角定妆（1 张）+ 核心交互道具/产品（1–2 张）+ 场景环境基调图（1 张）**。
  - 实测避坑：人物与产品参考图优先用**纯色或干净背景**，避免模型把参考图里的杂物强行搬进新镜头；Prompt 首句必须按序指明每张参考图用途（例：`Using the reference images for the copper-haired woman, the matte black thermos, and the sunlit minimalist kitchen...`）。
- **`r2v` 与首尾帧硬互斥机制（源码级铁律）**：
  - Google Flow 协议层一旦检测到任一输入为 `image_ref`（`role: "ref"`）或总输入图 > 2 张，立即切入 `r2v`（Ingredients to Video）自由构图模式，**首帧 `image` 与尾帧 `image_end` 的像素级起止构图约束会完全失效**。因此工坊校验器严禁在 Flow 视频节点混接 `image`/`image_end` 与 `image_ref`。

### 2. `flow-video` / `veo-lite`（Veo 3.1 Lite · 次选：仅显式点名或对比分支）

- **次选定位红线**：`veo-lite` **绝不作为短镜默认模型**；仅当用户或项目设置明确指定 `veo-lite`，或在 `compare_select` 多模型 A/B 盲测中作为与 `omni-1.2-flash` 的对比分支时才启用。
- **4 / 6 / 8s 步长铁律**：
  - **CLI 默认值必改**：`oc-studio video` 的 `--duration` 默认值为 `5`！选用 `--model veo-lite` 时**必须显式指定 `--duration 4`、`6` 或 `8`**，否则工作流校验直接抛 `400 INVALID_INPUT: 视频时长 5s 不可用，请选择 4、6、8 秒`。
  - **非步长向上取整规则**：当分镜编排传入小数或非步长时长（如 `4.2s`、`5s`、`7s`）进入底层适配器时，`clipSeconds` 会按 `Math.ceil(whole / 2) * 2` 向上取整请求 `6s` 或 `8s`，再由合成节点裁剪。实战按镜头叙事节奏直接显式选定 `4s`（快切微动）、`6s` 或 `8s`（完整起落幅电影光影短镜）；若需精确卡 `5s`/`7s`/`9s+` 口播秒数，直接选用 `omni-1.2-flash`。
  - **`r2v` 模式固定选 8s**：Google Flow 上游在 Veo 3.1 Lite 的 Ingredients（`r2v`）模式下仅以 **8 秒**运行，接 `image_ref` 时统一设 `durationSec: 8`。
- **最多 3 图（`maxSources: 3`）的取舍**：
  - `i2v` 首帧占 1 张，首尾帧占 2 张；`r2v` 最多 3 张 `image_ref`，遵循 **「1 人物 + 1 产品/核心道具 + 1 空间环境」** 最简三元锚定，禁止把 3 个名额全喂同一角度近照。锚点 > 3 张时直接换 `omni-1.2-flash`。
- **物理光影与原生音画实测**：
  - 强于写实光学质感（浅景深焦外光斑、皮肤自然肌理、水面/金属材质反射）与瞬态动作音效同步（如开关咔哒声、刀刃切菜声、雨打车窗声）。对白上限建议 **1 句短台词（英文 ≤ 12 词 / 中文 ≤ 18 字）**，多轮对话改用 `omni-1.2-flash` 或后期叠工坊 `dialogue` / `gen_tts`。

### 3. `muse-video` / `muse-video`（Muse 视频）

- **定位与 ~10s 叙事节奏**：
  - 仅在 `oc-studio status --json` 显示 `muse-video` 在线可用时选用；支持 `16:9`、`9:16` 及 Flow 视频不支持的 **`1:1` 方形画幅**。
  - 单次生成固定约 **10 秒**，不可缩短或指定秒数。Prompt 应按“建立环境（0–3s）→ 主体动作推进（3–7s）→ 姿态稳定收尾（7–10s）”设计连贯单拍，避免动作过早结束导致后半程画面空转。
- **独有 `video.extend` 原生快照续作机制与三大硬限制**：
  - **机制**：Muse 每次生成成功会在 take `meta` 写入 `snapshotId`。在 DAG 中将上游 Muse `gen_video.video` 连到下游 Muse `gen_video.video` 并设 `config.mode: "extend"`，运行器自动携带 `resumeSnapshotId` 在原生成潜空间上无缝续拍 ~10s，人物物理惯性与背景纹理连续度高于抽帧重绘。
  - **限制 ①（必须同源原始快照）**：外部上传视频、Flow 生成的视频、或经过 `proc_upscale` / `compose_cut` 处理后的视频均无 Muse `snapshotId`，不可跑 `video.extend`（否则报 `video.extend needs a snapshot`；此类视频续拍一律走 `proc_extract_frame` + `i2v`）。
  - **限制 ②（端口纯净互斥）**：`mode: "extend"` 时只连 `video` 端口，**严禁同时连接 `image` 首帧或 `image_ref` 参考图**。
  - **限制 ③（无尾帧控制 + CLI 边界）**：`muse-video` **全模式不支持 `image_end` 尾帧**；此外 `oc-studio video` 快捷命令无 `--extend` 参数，`video.extend` 须通过 `oc-studio workflow patch` + `oc-studio workflow run` 编排执行。

---

## 三、5 种生成模式精确决策表与「双锁」标准两步法

### 1. 五大模式精确映射表

| 模式 | DAG `gen_video` 连线端口 | `config.mode` | 底层 `op` | 可用模型 | 唯一适用场景与硬约束 |
|---|---|---|---|---|---|
| **① 纯文生视频 (`t2v`)** | 仅 `text`（或只填 `config.prompt`），**0 图片连线** | `"t2v"` | `video.from_text` | `omni-1.2-flash` / `veo-lite` / `muse-video` | 氛围空镜、自然奇观、无需锁定特定人脸或固定开场构图的镜头。有任一图片连线时严禁设 `t2v`。 |
| **② 单首帧图生 (`i2v`)** | 起图 → `image`（**不接** `image_end` / `image_ref`） | `"i2v"` | `video.from_image` | `omni-1.2-flash` / `veo-lite` / `muse-video` | 海报/商品图/照片微动效、已知精确第 0 秒构图的镜头、尾帧抽帧接力。Prompt 只写**变化增量**。 |
| **③ 首尾帧过渡 (`i2v` 双帧)** | 起图 A → `image` **且** 终图 B → `image_end`（**禁接** `image_ref`） | `"i2v"` | `video.from_image` | `omni-1.2-flash` (≤10s) / `veo-lite` (4/6/8s) | Before/After 状态揭示、远景推至精确特写定格。严禁只接 `image_end`；缺终图 B 时用 `A → gen_image(mode:"edit")` 生成 B 只接 `image_end`。 |
| **③-Loop 同图无缝循环** | 同一张图同时接 `image` **与** `image_end` + **节点顶层**写 `"sameFrameLoop": true` | `"i2v"` | `video.from_image` | `omni-1.2-flash` (≤10s) / `veo-lite` (4/6/8s) | **仅限用户明确要求无缝循环（Loop）或动作结尾回到原帧**。`sameFrameLoop: true` 必须写在节点对象顶层（禁放 `config` 内，否则尾帧边会被自动剥离）。**锁机位、保文字、原地旋转严禁首尾接同图！** |
| **④ 参考图生视频 (`r2v`)** | 1..N 张锚点图 → `image_ref`（**不接** `image` / `image_end`） | `"r2v"` | `video.from_image` | `omni-1.2-flash` (≤6 图) / `veo-lite` (≤3 图, 8s) | 跨切镜（如正反打、异地多场景）锁定同一角色/服装/产品外观，但允许模型按每镜新景别自由构图。 |
| **⑤ 原生快照延长 (`extend`)** | 上游同源 Muse `gen_video.video` → `video`（**0 图片连线**） | `"extend"` | `video.extend` | 仅 `muse-video` | 上游为带原始 `snapshotId` 的 Muse 视频节点，需沿原潜空间物理运动无缝续拍 ~10s。 |

### 2. 「同时要锁角色/产品身份 + 锁开场精确构图」标准两步解法

在 Google Flow（`omni-1.2-flash` / `veo-lite`）中，**不能**把角色定妆图接 `image_ref` 的同时又把分镜构图接 `image`。标准工程解法是**把“身份融合”前置到生图节点，把“纯净运动”留给视频节点**：

1. **第一步（多图锚定出首帧，`gen_image`）**：将角色定妆照、产品实拍图、场景参考图全部连入 `gen_image.image`（多图锚点融合或批量分镜首帧选 `provider: "flow-image", model: "nano3", mode: "i2i"`；含精确排版文字、严苛品牌色或复杂空间约束选 `provider: "gpt-image", model: "gpt-image-2"`），生成一张**既 100% 锁死人物/产品外观、又锁死第 0 秒景别构图**的完美首帧。
2. **第二步（单首帧纯净驱动，`gen_video`）**：将 `gen_image.image` **仅连入** `gen_video.image`（`config.mode: "i2v"`，**`image_ref` 保持空置**），Prompt 只写机位运动与主体动作增量。若需跨镜一致性质检，把原角色定妆照连入下游 `qa_inspect.image_ref`。

---

## 四、运镜词表、Prompt 黄金公式与 4 大实战正反示例

### 1. 高遵循度电影运镜词表（优先英文摄影术语或精准中文动词）

| 控制维度 | 推荐精准指令（高遵循度） | 适用效果与避坑提示 |
|---|---|---|
| **景别与焦段** | `Extreme close-up, macro lens`（微距大特写） / `Medium close-up (MCU), 85mm shallow depth of field`（中近景浅景深） / `Wide establishing shot, 24mm deep focus`（广角大远景） | 把景别写在 Prompt **最开头第 1 短语**，模型先定画幅透视再摆主体。 |
| **锁死机位** | `Locked-off static camera on tripod`（三脚架锁死固定机位） | **保护画面文字/Logo、微表情、室内静物光影变化必加**，彻底消除背景果冻漂移。 |
| **推 / 拉（物理位移）** | `Slow dolly in toward [主体]`（慢推近） / `Smooth dolly out revealing [环境]`（慢拉远揭示） | 优先用物理 `dolly in/out`（带真实前景视差），少用光学 `zoom in/out`（扁平易失真）。 |
| **摇 / 俯仰** | `Slow pan left to right`（水平慢摇） / `Gentle tilt up from boots to face`（由下向上微仰） | 摇拍速度必须标 `slow` / `gentle`，快摇（whip pan）极易导致中间帧结构崩塌。 |
| **移 / 跟拍** | `Lateral tracking shot moving right at walking pace`（横向同速移拍） / `Steadicam follow shot from behind`（背跟斯坦尼康） | 人物行走长镜头首选，保持主体在画面中的相对比例稳定。 |
| **升 / 降 / 小角度环绕** | `Crane shot rising low to high`（摇臂升起） / `Subtle 30-degree parallax orbit around the stationary product`（30° 微视差环绕） | 产品环绕单镜控制在 **15°–45°**（最多 90°）；**严禁单镜 360° 旋转**，背面必脑补变形。 |

### 2. 视频 Prompt 六段式黄金公式（甜点长度 50–80 词）

```text
[1. 景别 + 机位运动 + 景深焦段] + [2. 主体锚点（2–3 个可见特征，i2v 不重抄已知细节，r2v 点名参考图）]
+ [3. 单一核心动作增量（明确“什么怎么动” + “什么保持静止不动”；>8s 加 [00:00-00:05] 时间戳）]
+ [4. 空间物理细节（风、雨、蒸汽、反光等可拍摄现象）] + [5. 光影氛围与色调材质]
+ [6. 原生声音落点：Speaker says, "短台词." | SFX: 具体动作音效. | Ambient noise: 环境底噪.]
```

- **三条硬纪律**：
  1. **单镜一主动作**：4–6s 限 1 个动作，8–10s 限 1–2 个顺承节拍，12–15s 必须写时间戳分段。
  2. **参数与正文分离**：画幅（`16:9`/`9:16`）、时长（`durationSec`）只填工具参数，不写进 Prompt 正文；文字叠加与硬切转场留给 `compose_cut`。
  3. **正向具象替代否定与空话**：删掉 `cinematic masterpiece, epic, amazing` 等空话；把 `no people, no clutter` 改写为正向空景 `an empty minimalist concrete courtyard with only a single wooden chair`。

---

### 3. 四大高频场景正反对比与真实 CLI / DAG 配置

#### 示例 ①：海报 / 产品首帧微动效（锁包装文字零崩坏 · 默认主力 `omni-1.2-flash` 6s `i2v`）

- ❌ **反面踩坑**：将精华液产品海报同时接 `image` 和 `image_end` 企图保住瓶身文字，Prompt 写 `"Dynamic 360-degree camera spin around the serum bottle, magical glowing aura, epic luxury ad, keep bottle label text crystal clear"`。
  - **翻车根因**：首尾同图无 `sameFrameLoop` 被剥离或锁死；360° 旋转迫使模型重绘瓶身透视，导致印刷文字瞬间融化成乱码。
- ✅ **正面黄金写法**（Prompt the Delta：锁死机位与瓶身，只动水珠、冷雾与掠过的高光；默认直选主力 `omni-1.2-flash`，仅当用户点名或建 `compare_select` 对比分支时另配 `veo-lite` 4/6/8s）：
  - **Prompt**：`Macro close-up, locked-off static camera, shallow depth of field. The frosted glass serum bottle and its printed label remain completely stationary and sharp in the center. A single condensation droplet glides slowly down the left glass shoulder while soft golden morning caustic light sweeps gently across the wet slate surface behind it. Warm rim lighting, natural refraction. SFX: a delicate water drop chime. Ambient noise: quiet spa room tone.`
  - **真实 `oc-studio video` 命令**：
    ```bash
    oc-studio video "Macro close-up, locked-off static camera, shallow depth of field. The frosted glass serum bottle and its printed label remain completely stationary and sharp in the center. A single condensation droplet glides slowly down the left glass shoulder while soft golden morning caustic light sweeps gently across the wet slate surface behind it. Warm rim lighting, natural refraction. SFX: a delicate water drop chime. Ambient noise: quiet spa room tone." \
      --project <project_id> \
      --provider flow-video \
      --model omni-1.2-flash \
      --aspect 9:16 \
      --duration 6 \
      --image /home/agent/.openclaude/uploads/serum-poster.png \
      --wait --download --json
    ```
  - **DAG `gen_video` 节点配置 JSON**（仅连 `poster_asset.image -> vid_product.image`）：
    ```json
    {
      "id": "<vid_product_uuid>",
      "kind": "gen_video",
      "label": "镜头 01 · 产品微动效",
      "position": { "x": 440, "y": 120 },
      "config": {
        "provider": "flow-video",
        "model": "omni-1.2-flash",
        "mode": "i2v",
        "aspect": "9:16",
        "durationSec": 6,
        "prompt": "Macro close-up, locked-off static camera, shallow depth of field. The frosted glass serum bottle and its printed label remain completely stationary and sharp in the center. A single condensation droplet glides slowly down the left glass shoulder while soft golden morning caustic light sweeps gently across the wet slate surface behind it. Warm rim lighting, natural refraction. SFX: a delicate water drop chime. Ambient noise: quiet spa room tone."
      }
    }
    ```

#### 示例 ②：纯文生电影感有声叙事镜头（时间戳分拍 + 原生对白音效 · `omni-1.2-flash` 10s `t2v`）

- ❌ **反面踩坑**：`"A chef cooking in a kitchen, chopping onions, searing steak, plating dessert, walking out to serve customers and giving a speech about his passion for food, 10 seconds, 16:9, no subtitles"`。
  - **翻车根因**：10 秒塞入 4 个跨机位动作导致空间瞬移与多手畸变；长篇台词导致口型错乱与尾音截断。
- ✅ **正面黄金写法**（同空间两拍时间戳 + ≤12 词短对白 + 分离式 `SFX` / `Ambient noise`）：
  - **真实 `oc-studio video` 命令**：
    ```bash
    oc-studio video "[00:00-00:05] Medium close-up, slow dolly in, 50mm shallow depth of field on a pastry chef in a charcoal apron placing a mint leaf onto a warm chocolate tart with tweezers, thin steam rising under warm tungsten light. [00:05-00:10] The chef looks up toward the pass with a calm smile and says, \"Table four is ready.\" Natural film grain, moody kitchen bokeh. SFX: tweezers lightly tap the porcelain rim. Ambient noise: gentle pan sizzle and distant muffled kitchen clatter." \
      --project <project_id> \
      --provider flow-video \
      --model omni-1.2-flash \
      --aspect 16:9 \
      --duration 10 \
      --wait --download --json
    ```
  - **DAG `gen_video` 节点配置 JSON**（无任何图片输入边）：
    ```json
    {
      "id": "<vid_chef_uuid>",
      "kind": "gen_video",
      "label": "镜头 02 · 主厨出餐",
      "position": { "x": 440, "y": 120 },
      "config": {
        "provider": "flow-video",
        "model": "omni-1.2-flash",
        "mode": "t2v",
        "aspect": "16:9",
        "durationSec": 10,
        "prompt": "[00:00-00:05] Medium close-up, slow dolly in, 50mm shallow depth of field on a pastry chef in a charcoal apron placing a mint leaf onto a warm chocolate tart with tweezers, thin steam rising under warm tungsten light. [00:05-00:10] The chef looks up toward the pass with a calm smile and says, \"Table four is ready.\" Natural film grain, moody kitchen bokeh. SFX: tweezers lightly tap the porcelain rim. Ambient noise: gentle pan sizzle and distant muffled kitchen clatter."
      }
    }
    ```

#### 示例 ③：起止两帧丝滑受控过渡（同几何空间状态演变 · `omni-1.2-flash` 8s `image` + `image_end`）

- ❌ **反面踩坑**：首帧用“正午街道远景”，尾帧用“深夜卧室特写”，同时还把主角头像接进 `image_ref`，设 `durationSec: 12`。
  - **翻车根因**：首尾两帧透视几何与光影毫无连续物理路径，中间帧必融化变形（Morphing）；混接 `image_ref` 触发校验阻断；带尾帧设 `12s` 超出 `maxEndFrameSec: 10` 直接报 400。
- ✅ **正面黄金写法**（首尾两帧由同一首帧经 `gen_image(mode:"edit")` 派生，保持房间透视一致，仅变“黄昏未开灯 → 夜幕暖灯亮起”，`durationSec: 8` ≤ 10s）：
  - **真实 `oc-studio video` 命令**：
    ```bash
    oc-studio video "Medium wide shot, gentle dolly in toward the oak study desk. As dusk settles outside the rain-streaked window, a hand reaches into frame and flips the brass desk lamp switch; warm amber light blooms across the open sketchbook while the room architecture stays completely stable. SFX: a crisp brass toggle click followed by a soft filament hum. Ambient noise: steady rain tapping against window glass." \
      --project <project_id> \
      --provider flow-video \
      --model omni-1.2-flash \
      --aspect 16:9 \
      --duration 8 \
      --image /home/agent/.openclaude/generated/studio-desk-dusk.png \
      --end-frame /home/agent/.openclaude/generated/studio-desk-lit.png \
      --wait --download --json
    ```
  - **DAG `gen_video` 节点与双帧连线 JSON**（`img_start.image -> vid_trans.image` 且 `img_end.image -> vid_trans.image_end`）：
    ```json
    {
      "upsertNodes": [
        {
          "id": "<vid_trans_uuid>",
          "kind": "gen_video",
          "label": "镜头 03 · 书房亮灯过渡",
          "position": { "x": 800, "y": 120 },
          "config": {
            "provider": "flow-video",
            "model": "omni-1.2-flash",
            "mode": "i2v",
            "aspect": "16:9",
            "durationSec": 8,
            "prompt": "Medium wide shot, gentle dolly in toward the oak study desk. As dusk settles outside the rain-streaked window, a hand reaches into frame and flips the brass desk lamp switch; warm amber light blooms across the open sketchbook while the room architecture stays completely stable. SFX: a crisp brass toggle click followed by a soft filament hum. Ambient noise: steady rain tapping against window glass."
          }
        }
      ],
      "upsertEdges": [
        { "sourceNodeId": "<img_start_uuid>", "sourcePort": "image", "targetNodeId": "<vid_trans_uuid>", "targetPort": "image" },
        { "sourceNodeId": "<img_end_uuid>", "sourcePort": "image", "targetNodeId": "<vid_trans_uuid>", "targetPort": "image_end" }
      ]
    }
    ```

#### 示例 ④：长片尾帧抽帧接力 + 角色锚点续拍（`offsetSec: 0.08` + `Prompt the Delta` + `seamTrimSec: 0.08`）

- ❌ **反面踩坑**：抽帧设 `offsetSec: 0` 抽到末尾编码黑帧；第 2 镜 Flow `gen_video` 同时连 `ext1.image -> vid2.image` **和** `char_anchor.image -> vid2.image_ref`（触发 Flow 首帧与 `image_ref` 混接报错！）；第 2 镜 Prompt 又把第 1 镜“举起相机拍照”重抄一遍导致动作鬼畜重演；忽略已自动执行的接力微裁又手裁一遍，导致动作跳帧。
- ✅ **正面黄金写法**：
  1. 第 1 镜用「角色锚点 `char_anchor` → `gen_image(mode:"i2i")` 出首帧 `img_s1` → 只接 `vid1.image`」实现身份+构图双锁；
  2. 用 `proc_extract_frame(position: "last", offsetSec: 0.08)` 抽取 `vid1` 倒数 0.08s 清晰尾帧，**只接 `vid2.image`**（`mode: "i2v"`，不混接 `vid2.image_ref`）；将角色锚点 `char_anchor` 连入 `qa_inspect.image_ref` 核验跨镜不崩脸（若接力超过 2–3 跳需防漂移重锚定，可将抽出的尾帧 + `char_anchor` 连入 `gen_image(mode:"edit")` 修出无漂移目标帧接 `vid2.image_end`）；
  3. `vid2` 严格采用 **Prompt the Delta**（只写新发生的迈步跟拍，原词复述风衣与雨夜霓虹光影以防色温跳变）；
  4. 核接缝是否识别为接力（通常自动微裁 `0.08s`）。仅明确要从第 2 镜起统一裁切才显式设 `seamTrimSec`，不要重复扣时。
  - **真实 CLI 抽帧 + 续拍命令**（单步调试法）：
    ```bash
    # 1) 抽取第 1 镜倒数 0.08s 清晰尾帧并落盘
    oc-studio extract-frame <project_id> \
      --video-node <vid1_node_id> \
      --position last \
      --offset-sec 0.08 \
      --wait --download --json

    # 2) 用抽出的尾帧作为第 2 镜首帧续拍（Prompt 只写增量动作，复述相同光影词汇）
    oc-studio video "Steadicam medium tracking shot continuing seamlessly from the opening pose: she lowers the vintage camera against her beige trench coat and walks briskly across the rain-slicked crosswalk toward the warm amber cafe window. Wet neon reflections on asphalt, cool blue-teal night ambiance. SFX: leather boots splashing lightly on wet pavement. Ambient noise: soft city rain." \
      --project <project_id> \
      --provider flow-video \
      --model omni-1.2-flash \
      --aspect 16:9 \
      --duration 6 \
      --image /home/agent/.openclaude/generated/studio-<extracted_sha12>.png \
      --wait --download --json
    ```
  - **DAG 补丁片段**（`<char_anchor_uuid>` 为已准备好的项目角色图节点）（`oc-studio workflow patch <project_id> --patch-file relay.json`）：
    ```json
    {
      "upsertNodes": [
        {
          "id": "<img_s1_uuid>",
          "kind": "gen_image",
          "label": "镜头 01 首帧（锚点双锁）",
          "position": { "x": 400, "y": 200 },
          "config": {
            "provider": "flow-image",
            "model": "nano3",
            "mode": "i2i",
            "aspect": "16:9",
            "prompt": "Medium shot of the woman from the reference image in a beige trench coat holding a silver rangefinder camera at a rain-slicked night street corner, warm amber cafe glow across the street, blue-teal neon reflections."
          }
        },
        {
          "id": "<vid1_uuid>",
          "kind": "gen_video",
          "label": "镜头 01 视频",
          "position": { "x": 760, "y": 200 },
          "config": {
            "provider": "flow-video",
            "model": "omni-1.2-flash",
            "mode": "i2v",
            "aspect": "16:9",
            "durationSec": 5,
            "prompt": "Medium shot, subtle dolly in. She raises the silver camera to her eye, presses the shutter, and glances toward the warm amber cafe across the wet street. Wet neon reflections, cool blue-teal night ambiance. SFX: mechanical camera shutter click. Ambient noise: soft city rain."
          }
        },
        {
          "id": "<ext1_uuid>",
          "kind": "proc_extract_frame",
          "label": "抽取镜头 01 尾帧",
          "position": { "x": 1120, "y": 200 },
          "config": { "position": "last", "offsetSec": 0.08, "timeSec": 0 }
        },
        {
          "id": "<vid2_uuid>",
          "kind": "gen_video",
          "label": "镜头 02 视频（尾帧接力）",
          "position": { "x": 1480, "y": 200 },
          "config": {
            "provider": "flow-video",
            "model": "omni-1.2-flash",
            "mode": "i2v",
            "aspect": "16:9",
            "durationSec": 6,
            "prompt": "Steadicam medium tracking shot continuing seamlessly from the opening pose: she lowers the silver camera against her beige trench coat and walks across the rain-slicked crosswalk toward the warm amber cafe window. Wet neon reflections, cool blue-teal night ambiance. SFX: boots stepping on wet asphalt. Ambient noise: soft city rain."
          }
        },
        {
          "id": "<qa2_uuid>",
          "kind": "qa_inspect",
          "label": "跨镜角色一致性质检",
          "position": { "x": 1840, "y": 200 },
          "config": {
            "criteria": "对比角色定妆锚点，核验镜头 02 面部身份、米色风衣质感与雨夜色温连贯性"
          }
        },
        {
          "id": "<cut1_uuid>",
          "kind": "compose_cut",
          "label": "接力微裁与影调统一合成",
          "position": { "x": 2200, "y": 200 },
          "config": {
            "resolution": "1080p",
            "subtitles": "none",
            "ducking": true,
            "grade": "film",
            "transition": "auto",
            "keepVideoAudio": true
          }
        }
      ],
      "upsertEdges": [
        { "sourceNodeId": "<char_anchor_uuid>", "sourcePort": "image", "targetNodeId": "<img_s1_uuid>", "targetPort": "image" },
        { "sourceNodeId": "<img_s1_uuid>", "sourcePort": "image", "targetNodeId": "<vid1_uuid>", "targetPort": "image" },
        { "sourceNodeId": "<vid1_uuid>", "sourcePort": "video", "targetNodeId": "<ext1_uuid>", "targetPort": "video" },
        { "sourceNodeId": "<ext1_uuid>", "sourcePort": "image", "targetNodeId": "<vid2_uuid>", "targetPort": "image" },
        { "sourceNodeId": "<vid2_uuid>", "sourcePort": "video", "targetNodeId": "<qa2_uuid>", "targetPort": "video" },
        { "sourceNodeId": "<char_anchor_uuid>", "sourcePort": "image", "targetNodeId": "<qa2_uuid>", "targetPort": "image_ref" },
        { "sourceNodeId": "<vid1_uuid>", "sourcePort": "video", "targetNodeId": "<cut1_uuid>", "targetPort": "video" },
        { "sourceNodeId": "<qa2_uuid>", "sourcePort": "video", "targetNodeId": "<cut1_uuid>", "targetPort": "video" }
      ]
    }
    ```
    > **后处理提示**：多镜或 720p 素材定稿后，可按需运行 `oc-studio upscale --project <project_id> --source-id <takeId_or_assetId> --scale 1080p --wait --download`（支持 `1080p` / `4k`，原生超分不可用时自动回退本地 FFmpeg 超分）。

---

## 五、高频翻车排障表

| 高频翻车症状 / 报错 | 真实根因 | 标准排障与修复动作 |
|---|---|---|
| **首尾接同一张图后画面僵死不动，或尾帧连线被系统自动剔除** | 误用首尾同图来“锁机位/保文字”。未标顶层 `sameFrameLoop: true` 时导演边规划器会自动移除冗余同图尾帧；标了但未写往返动作则模型直接静止。 | 锁机位/保文字**只接 `image` 首帧**，Prompt 加 `Locked-off static camera`。仅做真无缝循环（Loop）时才双端接同图，并在节点顶层写 `"sameFrameLoop": true`，写明“由起点运动至峰值再平滑回位”。 |
| **报错 `Flow 的首尾帧与 image_ref 不能混接` 或起止姿态完全丢失** | 在 `omni-1.2-flash` / `veo-lite` 上同时连了 `image`（或 `image_end`）和 `image_ref`；Flow 一见 `ref` 即强制切 `r2v`。 | 拆为标准两步法：所有参考锚点先连 `gen_image(mode:"i2i")` 合成目标首帧，再将该首帧**单独连入** `gen_video.image`（清空 `image_ref`）。 |
| **人物多手多腿、肢体融化、空间瞬移或面部中途崩坏** | ① 单镜塞入 ≥3 个动作；② 首帧手部处于半遮挡裁切边缘；③ 首尾两帧景别/角度跨度过大被强行单镜插值。 | ① 单镜减至 1 个核心动作，长镜加时间戳拆拍；② 首帧裁好 `16:9`/`9:16`，确保面部清晰、手部完整入画或完全出画；③ 大跨度机位改走独立两镜硬切（Cuts 藏瑕疵优于硬融）。 |
| **海报、包装、UI 或招牌上的文字随镜头运动扭曲成乱码** | 视频扩散模型在透视旋转或大幅移镜下无法维持高频文字笔画拓扑。 | ① 改用 `Locked-off static camera` 固定机位首帧 `i2v`，明确含字物体 `remains completely stationary`，仅动光影/流体/背景；② 营销标题与字幕一律留给 `compose_cut` 或后期叠加，不在视频 Prompt 里要求生成新文字。 |
| **尾帧接力拼接处闪黑、“咯噔”顿一下或连续接力越拍越糊** | ① `offsetSec=0` 抽到末尾编码衰减帧；② 下段首帧与上段尾帧完全相同导致接缝处重复静止 2–3 帧；③ 下段重抄上段已完成动作或多跳累积色偏。 | ① `proc_extract_frame` 保持 `position: "last", offsetSec: 0.08`；② `compose_cut` 默认保持 `transition: "auto"`（引擎自动识别 `proc_extract_frame` 接力接缝做硬切并微裁 `0.08s`，独立切镜自动淡化且不误裁首帧；亦可显式设 `seamTrimSec: 0.08`）并设统一 `grade`；③ 下段只写增量动作并原词复述光影环境；连续抽帧接力 ≤3 跳，超 3 跳回引原始角色锚点经 `gen_image` 重校准首帧。 |
| **校验报错 `视频时长 5s 不可用` / `带尾帧时请选择 3–10 秒` / `仅支持 16:9 或 9:16`** | ① `oc-studio video` 默认 `--duration 5` 直接撞上 `veo-lite` 的 `4/6/8s` 步长；② `omni-1.2-flash` 接 `image_end` 后仍传 `11–15s`；③ Flow 视频传了 `1:1`。 | ① `veo-lite` 显式传 `4`/`6`/`8`（`r2v` 固定传 `8`）；② `omni-1.2-flash` 带尾帧收紧至 `≤10s`；③ Flow 视频只用 `16:9`/`9:16`（方形视频仅在已开通 `muse-video` 时可用）。 |
| **Muse 报 `不支持指定尾帧` 或 `video.extend needs a snapshot`** | `muse-video` 无尾帧能力；或拿外部上传视频、Flow 视频、超分/合成后视频去跑 `video.extend`。 | 需要首尾帧改选 `omni-1.2-flash`（用户点名时可选 `veo-lite`）；无原始 Muse `snapshotId` 的视频续拍改走 `proc_extract_frame` + `i2v`。 |
| **通道报 `BRIDGE_OFFLINE` / `*_NOT_ENABLED` / `FLOW_QUEUE_FULL`** | 桥接离线、账号未开通该通道或上游并发槽满。 | 先查 `oc-studio status --json`；`FLOW_QUEUE_FULL` 属瞬态排队可等待；离线或未开通时**严禁暗换用户指定模型或死循环重试**，立即透明告知原因与当前就绪的可用替代通道，由用户确认。 |

---

## 快速选型红线（1分钟速查）

- **`flow-video` / `omni-1.2-flash`（全时长默认首选主力，3–15s 全覆盖）**：`16:9`/`9:16`，连续整数 `3–15s`（带尾帧 `≤10s`），≤ 6 图，画质、物理真实感、提示词遵循度、跨镜一致性与原生多角色对白口型全面最优；首尾帧严禁混接 `image_ref`，双锁（身份 + 构图）走两步法先 `gen_image(mode="i2i")` 出首帧再单接 `image`。需要保留原生 48kHz 视频环境声时在 `compose_cut` 开 `keepVideoAudio: true`。
- **`flow-video` / `veo-lite`（次选：仅限用户显式点名或 `compare_select` 多模型对比分支，禁作短镜默认）**：`16:9`/`9:16`，仅 `4`/`6`/`8s` 步长 2s（`oc-studio video` 必改默认 5s；`r2v` 固定 8s），≤ 3 图；支持首尾帧（禁混 `image_ref`）。
- **`muse-video` / `muse-video`（在线时 ~10s 叙事与同源续拍）**：固定约 `10s`，支持 `16:9`/`9:16`/`1:1`，≤ 4 图，不支持尾帧；独有同源快照 `video.extend`（禁混接图片）；仅在线可用时选用，离线或未开通绝不静默暗换。
