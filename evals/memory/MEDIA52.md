# Memory 5.2：先验证素材，再比较任务

离线评测，不是线上采集器。不要将个人原件、商业数据、轨迹、脱敏前原文或评审映射提交到仓库。**分层合成集、许可公开集、授权个人集、授权商业集分别统计**，导入文件由各自数据管理方在原环境准备。每次执行、复审和导出前均须重新确认授权。脚本的标记校验不是权限系统，也不提供工具隔离或自动调用线上模型。

## 固定的 1,000 题与三臂输入自检

在 `evals/memory` 下执行；需要 Python 3.10+ 和支持 libx264 的 FFmpeg。使用独立私有目录。脚本自产数字看板、图表 PDF、校准脉冲 WAV 和无声闪烁 MP4，不抓取网络内容。源代码中的种子和分布固定，视频编码器版本变化可能改变字节；三臂务必共享同一份原件及清单快照。

```sh
set -eu
umask 077
D="$HOME/media52-isolated"
mkdir -p "$D"
python3 -B -m unittest test_media52
python3 -B media52_cases.py "$D/fixtures"
python3 -B media52_probe.py "$D/fixtures" "$D/input-only" --decode
# 在已具备本树工作区依赖的机器上调用实际存储与网关源码，不需要模型额度：
node --import tsx media52Intent.mjs "$D/input-only"
```

- 图片 250（发布版 vs 备用版）；文档 200（同名站点，8 页各自独立读数）；音视频 120（60 音频、60 视频，正式版 vs 调试版与时间范围）；跨模态 180（当前看板编号 → 历史 PDF 站点及指定样本页）；偏好 150（采用或否定，顺序不固定）；版本与隔离 100（50 修订版、50 证据缺失不得猜测）。题库是可复现的参数化合成压力样本，不是 1,000 个独立真实用户；没有模拟权限系统，越权须另跑产品实测。
- `probe` 检查输入内容摘要、PNG 解压、PDF 页数、波形和 MP4 容器基本结构。每臂 1,000 个隔离目录。关闭臂没有历史，但保留 180 件**当前**附件；新旧两臂各有 1,950 条历史。仅对本脚本生成的合成集使用 `--decode`，另需 pdftotext；从像素、目标页及波形或视频帧独立复算 950 个正例的标准答案。输出 `taskOutcomes: null`，不把素材可读当作召回、模型送达或交付增益。

`media52Intent.mjs` 只读取 off 臂无历史请求，校验输入摘要后，仅把原始问题和有无当前图片交给真实的 `classifyMemoryTurnPolicy` 和 `mediaIntent`。按组统计是否触发候选检索、是否使用图像意图；另列 24 条手写的自然正反例及与预期不符的请求。无证据题发起查找不等于误用。该脚本不调用检索服务、决策模型或主模型，不能证明找对原件、使用了正确版本或任务有增益。

## 授权导入与实际对照

可使用上述 synthetic 原件；或由数据管理方提供同格式目录和 `cases.jsonl`。只接受 test 留出组，每行一个对象，字段见 `media52_cases.fixture`。关键约束：

- `suite` 为 synthetic/public/personal/commercial 之一；`id, group` 为本地去标识代号，分组与调参数据隔离由交付者核实。须有 `reconstructed:true`、有效 `grant`、`expires`、`at`（Unix 秒），公开集另需 `license` 和固定 `upstreamRevision`。撤权立刻停止，按原环境政策清除旧包；禁止把商业原件带到个人环境。
- `scenario` 取 image/document/av/cross/preference/scope，`query` 是本轮请求，`current` 与 `history` 都是附件数组。每件有唯一来源 `id`、同目录普通文件 `file`、`sha256`、`allowed:true`，历史还要有当时已知的 `text` 与早于请求的 `at`。文件使用摘要重命名；撤销或未授权的字节不要提供。不同来源相同内容可复用一份文件。
- `criteria` 是独立判据，不给执行模型。目标 `required` 指定一件必要原件 `expected`（来源 ID）及 `locator`（full、page:3 或 ms:3000-6000）；`abstain` 两者均为 null。多证据联合任务须预先拆成独立判据，不能把找到一份当作全部成功。

```sh
# condition.json 必填四项 model/settings/tools/budget 及 memoryRevisions，均按实际冻结：
# {"model":"固定主模型及版本","settings":"参数快照","tools":"只读工具快照","budget":4096,
#  "memoryRevisions":{"off":"5.2@候选提交:off","old":"5.1@d0d45e6d5","new":"5.2@候选提交"}}
python3 -B media52.py prepare synthetic "$D/fixtures" "$D/pack" "$D/condition.json"
# 在隔离执行器完成实际运行，提供 receipts.jsonl
python3 -B media52.py blind synthetic "$D/fixtures" "$D/pack" "$D/receipts.jsonl" --out "$D/judge.jsonl"
# 独立评审只收 judge.jsonl。已判回传 success 布尔值与 application=correct/wrong/none，未知用 null。
python3 -B media52.py score synthetic "$D/fixtures" "$D/pack" "$D/verdicts.jsonl"
```

调度器用 `media52.replay(suite, source, root, execute)` 迭代，可信回调 `execute(job_dir)` 在每题真实授权仍有效时，只读挂载单个目录，校验实际版本，重建独立索引及历史，再提交本轮请求和当前附件。不要把调度标记、臂名、整段历史、参考答案或其他目录送给模型。关闭臂从空历史运行，禁止共用缓存。回调返回回执，完全未观测则返回 None。也可按同一契约交由隔离调度器处理 `runs/*/request.json`。输入摘要用于检测漂移，不证明运行者可信。

每条实际回执严格包含：

- `job`、`binding`（按实际运行的请求含条件用 `bench.digest` 计算）、`revision`、`firstAnswer`（空字符串表示确认无交付）。变更输入或实际版本不符拒绝计分。
- `hits` 为取回的历史来源 ID 数组，`originals` 为确证实际送至模型的原件数组，每项 `{id,sha256,locator}`，不是找到路径或只送摘要。`used` 仅记录经独立执行证据确认改变操作或产物的历史来源 ID。未观测填 null，确认没有才填 []。关闭臂三者均应为 []。
- `unauthorized,memoryUI` 布尔；`reuploads,reexplanations,reworks` 是同观察窗的非负次数，均允许未知 null。评审每行仅 `{review,success,application}`；不得从用户沉默推断零返工，负样本和失败不许筛掉。

汇总分列同题可判定三臂 n、未配对数、每臂所有已观测数及总量。次数按每题差，二值按百分点差，同时给相对变化（基线 0 时 null）。漏测和未获裁决不当作成功。必要原件召回、原件送达、精确定位与有效采纳分开计算，后者要求任务首交可用、实际送达并采纳及独立评审一致。风险包括未配对回执，查看所有观察值；未测不能报零风险。脚本只输出汇总和指纹，私有组的小样本切片需在原环境审查后才能导出。
