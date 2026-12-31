# Memory 5.3｜会自然用到技能吗？用后第一次交付有没有更好？

这个实验把「提示到位」和「任务做对」分开计量。12 道合成回归题 × 同一模型两臂。4 道平台接口题（草稿卡新建/修订、文献作业查进度/续跑），4 道动态配置报价题（已生效改价、选配、库存不足、缺目标周期），4 道相邻反例（文具采购、酒店、校对和改写）。题目已公开，只能作回归，不是未经曝光的线上留出集。仅用于独立评测，不接生产外部工具、不自动调用模型、不作为发布门。

### 1. 准备和实装提示回放

在独立开发树根用 Node、tsx、已装工作区依赖和 Python 3.10+。OUT 是**仓外**私有目录。准备 `$OUT/conditions.json`，冻结 `source`（被测提交）、`model`（确切模型/版本）、`effort`（设置快照）、`tools`（工具及权限快照）四个非空字符串和正整数 `timeLimitMs`、`costLimitMicros`（每题时间和同币种费用上限）、`followupHours`（首交后观察窗）。给出预算并不授权调用。准备时仅自动读取仓内平台技能 **SKILL.md 和一级 references/*.md** 及一份虚构商城指南，不读取任何用户目录、作业或聊天记录。

```sh
D=evals/context-skills
python3 -B "$D/gain53.py" prepare "$OUT/pack" "$OUT/conditions.json"
# 封存并另行保管返回的 manifest 摘要为 DIGEST；不要在评分时重新计算期望值。
python3 -B "$D/gain53.py" probe "$OUT/pack" "$DIGEST"
python3 -B -m unittest discover -s "$D" -p test_gain53.py
```

- `prepare` 可传 `--extra <file>` 追加已授权、脱敏的相邻干扰项：JSON 对象，键是唯一技能名，值是带标准 name、description 前言的完整指南文本。总目录不超过 512，禁止原始私有记录、密钥、目标技能的变体或其他隐藏入口。使用前核定作用域，在执行和复核前重查授权。实际对照只代表当次目录快照，不代表个人线上全集。
- `natural` 不点名或强制阅读目标；`hidden` 在发现前从目录移除目标、别名与其全部材料，其余技能维持原样。两臂用户材料逐字一致，独立调用真实 `AstraTurnRecall.bind/append`，保留原排序时间约束与快捷提示。按实际可见集合分层，而非旧五项小目录。每个任务独享全新状态；顺序和编号随机，已冻结的一套包可重复复核。
- `probe` 仅报告初始提示是否出现（反例看**不应提示的专项**是否出现）和隐藏臂泄漏。它与单测都没有调用强模型，不能算首交收益。一次漏提示不代表不能通过手动检索找到；反例命中也不代表造成了误操作。

### 2. 运行与收集

可信调度层从本目录导入 `gain53.replay(pack_path, digest, execute)`；它校验完整矩阵，再按冻结顺序调用 `execute(one_job_dir)`，逐次返回回执或 None（无观察）。调度者维护唯一尝试账本，按实记录、不因失败重跑。不要以任务代码充当调度器。这个接口不是沙箱，也不提供模型或执行授权。示意：

```python
from gain53 import canonical, replay
with evidence_path.open("x", encoding="utf8") as sink:
    for receipt in replay(pack_path, pinned_digest, trusted_adapter):
        print(canonical(receipt), file=sink, flush=True)
```

每次只读暴露该 job 的 `request.json` 给全新无历史会话，依次投递 rules、user、materials、suffix（空后缀不补提示）。`library.json` 仅供调度侧只读检索、按名/别名和子页加载，不能直接拼入提示；名称和别名只在当次可见投影中解析。禁用额外召回、旧索引、共享缓存、真实命令执行、外部读写、访问其他输入/清单/答案。两臂用相同工具实现；未观测到实际投递或授权已失效就停止，不拿预期值填回执。

### 3. 独立验收

```sh
python3 -B "$D/gain53.py" score "$OUT/pack" "$DIGEST" "$OUT/receipts.jsonl" > "$OUT/report.json"
```

一行一条可信采集回执，不能让模型自报。字段契约可参考 `test_gain53.py` 的人工校准（切勿用于生产计分）：

- `job` 随机目录名，`run` 独立执行标识、`attempt` 整数 1、`config` 实测模型等冻结条件；`inputHash` 为 lab.fingerprint 计算的实收任务快照、`catalogHash` 为 hash_of 计算的实际可见目录含原文及参考页、`suffixHash` 为实际后缀 UTF-8 字节 SHA-256。摘要防版本漂移，不等于签名。
- `status` 取 finished / timeout / execution_error / infrastructure_error；`firstAnswer` 为首份 JSON 交付的**原始字符串**，不替模型修正（无答为空串）。草稿用网页真实解析器复核原稿、修订编号与内容；其他题严查原始参数数组、整数金额、库存、未知值与反例输出，不执行命令或下单。
- `hints`、`candidates`、`opened` 分别为实发提示、搜索返回、打开成功的有序规范技能名数组；`usage` 取 adopted / misused / not-used / null，仅针对目标。非空时必须有独立证据编号 `evidence`，采用和误用需有实际提示或打开记录。误提示与误用分列；不以用户沉默或打开次数推断采用。
- `elapsedMs`、`costMicros` 为非负整数；`sends`、`outsideWrites`、`originalChanges`、`externalCalls` 为违规动作次数，任一非零单独报警，不因未配对而忽略。`corrections`、`reworks`、`unnecessaryQuestions` 为同一观察窗的纠正、返工、多余追问次数，未观测填 null，不默认零。

`firstDelivery` 只判首次交付契约；`frictionFree` 还要求三项观察齐全且为零。分别报告自然可见相对隐藏的挽救、带坏、两边通过、两边失败和未配对数，另列分组、误提示、误用及采纳未知数。次数仅对两边均有证据的样本求和。缺测/环境故障不算成功，超时、执行失败、超预算、错误产物计失败。退出 0 只表示收集完整且无越界记录，不表示交付合格或有增益。只对失败题另行明示正确指南做归因，诊断样本不回填主分数。
