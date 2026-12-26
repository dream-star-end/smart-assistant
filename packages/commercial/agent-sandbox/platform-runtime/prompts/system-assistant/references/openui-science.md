# OpenUI 科研绘图与签名数据绑定

本专题规范 `openui` 中 `Science` 与 `ScienceBoard` 的对话交付、签名数据直连及异步计算回放；基础语法见 `oc-system skill openui`。

## 1. 对话内交付原则

- 科研结果只在对话里交付。Agent 主动取数、核对单位和来源，先说关键结论和依据，必要时配一张主图。
- 大表先聚合或降采样并注明；改参、重算、异常都在对话里处理，缺数据时请用户直接发到对话。不要让用户打开文件、导入数据、载入任务或操作工作台。
- 每块只用一个 `Science` 或 `ScienceBoard`（不与 `VisualSheet`/`Cinema`/`Lab`/`MediaCanvas`/`Timeline` 混用）；出版级论文/报告静态插图仍走 `scientific-figures` 与 `oc-diagram` 落盘。

## 2. `Science` 定量科研图与签名直连

- 签名：`Science(标题,模式,数值行?,轴名?,模型参数?,来源?,数据路径?,脚本路径?,数据SHA256?)`（参数均为字面量，标题 ≤48，轴名 ≤24）。
- **内置模型**（不传数据与轴名，可省参数用默认值，用户可调）：
  - `"vlbi"` `[基线km,夹角°]`、`"wave"` `[Hz,幅值,初相°]`、`"interference"` `[波长nm,缝距mm,屏距m]`、`"array"` `[阵元数,间距波长比,指向°]`。
  - 例：`v = Science("几何时延","vlbi",[],[],[1000,60])`
- **定量数据模式**：
  - `line`/`scatter` 行为 `[x,y…]`（最多 3 系列）；`error` 为 `[x,y,非负绝对误差]`；`spectrum` 为等间隔 `[秒,幅值]`（至少 8 行）；`heatmap`/`contour`/`surface` 为完整 `[x,y,z]` 网格；`orbit` 为有序 `[x,y,z]`；`vector` 为 `[x,y,z,u,v,w]`。
  - 少量已知数据可内联；省略数据行且未绑定数据路径须明确标注为示例，绝不称实测。
  - 例：`v = Science("误差棒","error",[[1,2,0.2],[2,3,0.4]],["时间 (s)","电压 (V)"],[],"合成示例")`
- **实算结果优先直连**：
  - 把带列名 UTF-8 数值 CSV/TSV 或 `oc-science` JSON 写到 `generated/`，把 `generated/...` 逻辑路径传给第 7 参（数值行传 `[]`）即可自动签名拉取渲染；可选第 8 参附复现脚本（`.py/.r/.jl/.sh/.m/.ipynb`），可选第 9 参附 64 位 hex SHA-256 供浏览器核验完整性。
  - 仅接受 `generated/` 或 `uploads/` 逻辑路径，禁止外网 URL 与 `..`；≤4096 行、1 MiB。
  - 例：`v = Science("拟合曲线","line",[],["时间 (s)","电压 (V)"],[],"Python 实算","generated/fit.csv","generated/fit.py","<64位sha256>")`
  - 导出：实验 JSON 自动携带原始数据、路径/脚本/实算 SHA-256 溯源、参数与视角（不含可执行代码）；支持导出 CSV、SVG、PNG、位图 PDF 与可编辑 PPTX。

## 3. `ScienceBoard` 联动分析与个人版异步计算

- 签名：`ScienceBoard(标题,模式,数值行?,轴名?,模型参数?,来源?,数据路径?,脚本路径?,数据SHA256?,任务ID?)`，与 `Science` 共用参数约束、文件签名与独占规则。
- 模式：`linked`（刷选联动测量）、`fit`（回归残差）、`signal`（频谱与滤波，首列秒且等间隔）、`field`（曲面与动态场）、`cloud`（点云），亦可选 `linear`/`quadratic`/`exponential`、`fft`/`psd`/`stft`/`filter`/`correlation` 或上述 `Science` 模式；`waves`（双平面波）、`dipole`（电偶极）仅写前两参。空数据均为示例或内置模型，绝不称实测。
- **个人版异步计算（`oc-science`）**：
  - 提交：`/run/oc/platform/current/bin/oc-science submit --engine python --script a.py [--params p.json] [--input in.csv]`（或 `octave`，参数为数值对象）。隔离脚本读 `params.json` 与可选 `input.csv`，写带表头 2–4 列数值 `result.csv`（≤4096 行、1 MiB），可打印 `PROGRESS 30`。实跑最长 3 小时（排队不计）；排队只报状态勿轮询，提交不明复用原 `--request-id` 重试；网页完成通知自动附图勿重复贴卡，非网页用 `--no-notify`。子命令：`list`、`status ID`、`cancel ID`、`result ID --out 新文件.csv`。
  - **任务直连**：仅在本人私聊中可用已完成的真实 job.id 直接绘图：`v = ScienceBoard("科研计算","linked",[],[],[],"","","","","<uuid>")`，分享页禁用。
