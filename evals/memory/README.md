# 记忆回放：先固定任务，再比较交付

**这是离线诊断与盲评工具，不是线上采集器，不会自动请求主模型、运行用户工具或给 CI 增加 LLM 门。**
从仓库根运行。公开 QA、中文合成回归、个人版、商业版分别报告。检索、实际送达、采纳、首次交付各自计分，禁止用前一项代替后一项。

## 固定数据

public.json 为首轮确认的定位符，编号 P001–P120。种子 clarvy-mem-v1-20261227，按分层冻结，不按实验结果换题。仅定位符和自行编写的中文用例入库。数据/判分/日志置于仓库外的限制目录。保留原作者、数据卡、许可证；不再分发缓存、轨迹、原素材或画像。

|分组|固定上游版本（完整哈希见适配器）|许可与本地改动|
|---|---|---|
|lme|[LongMemEval cleaned，Wu 等](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/tree/98d7416c24c778c2fee6e6f3006e7a073259d48f)|MIT。S 完整历史，非 Oracle。抹原始 ID 和证据标记，按会话编号。8 个不可答题单列，不做正向检索计分。|
|persona|[PersonaMem-v2，bowen-upenn 等](https://huggingface.co/datasets/bowen-upenn/PersonaMem-v2/tree/ed956dea41521fc4499acbc63f966e0fd3c053ba)|[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。文本 32K，CSV 不含表头起算 1，40 个画像各一题；移除含画像的首个系统消息，按用户轮分段，重排选项，证据按片段匹配。检索只用原始请求，无选项。|
|lme2|[LongMemEval-V2，xiaowu0162 等](https://huggingface.co/datasets/xiaowu0162/longmemeval-v2/tree/f152293e235517d504809563c833d7190b8c713b)|[Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0)。Small 文本观察与动作，保留 8 题题图；去除思考和结果标签。没有公开证据轨迹标注，不能给证据命中率。不是完整视觉历史或实际操作任务。|

```bash
python3 -B -m unittest discover -s evals/memory
# 只有下面三次显式取数需要公网；不要在带真实用户数据的环境内执行下载。
set -euo pipefail
umask 077
D="$HOME/memory-eval-public"
mkdir -p "$D/lme"
curl -fsSL https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json | gzip -1 > "$D/lme/longmemeval_s_cleaned.json.gz"
python3 -B evals/memory/persona.py --fetch "$D/persona"
python3 -B evals/memory/lme2.py fetch --root "$D/lme2"
for s in lme persona lme2; do python3 -B evals/memory/bench.py verify "$s" "$D"; done
```

verify 逐题加载并核对文件，不调用检索。prepare 必须指定新目录，写出 blind.jsonl、judge.jsonl 和完成标志。lme2 的 200 段历史被每题复用，展开约 3 GB；日常只做流式 verify。使用图题时，调度器负责按数据集目录加载题图；缺图不能记为通过。检索进程只接收 blind 流，不挂载答案和原始语料。回放需隔离临时 HOME、禁网、禁真实副作用；脚本的离线设置不等于安全沙箱。

## 同题回放

```bash
for s in lme persona; do
  python3 -B evals/memory/bench.py prepare "$s" "$D" "$D/ready-$s"
  node --import tsx evals/memory/retrieve.mjs < "$D/ready-$s/blind.jsonl" > "$D/$s.hits"
  python3 -B evals/memory/bench.py retrieval "$D/ready-$s" "$D/$s.hits"
done
node --import tsx evals/memory/pointers.mjs
node --import tsx evals/memory/pointers.mjs --holdout
# 可选：显式提供本机已安装的 E5 模型目录；不下载、不外发，缺模型时失败。
OPENCLAUDE_QMD_MODEL_DIR=/path/to/qmd-e5 node --import tsx evals/memory/pointers.mjs --warm
# 只在隔离开发环境执行，真实 E5 与合成会话，检查本地有限回填、删除与拒权
OPENCLAUDE_QMD_MODEL_DIR=/path/to/qmd-e5 node --import tsx evals/memory/session.mjs
```

取两版代码执行同一份脚本和同一份输入。retrieve.mjs 只跑产品 hybridSessionSearch 的**无向量**分支，一题一份清空后的临时 FTS；每条历史片段当一条会话。literal 输入完整请求（lme 含问题日期），keywords 为固定的机械 OR 对照，不是模型。any@5 / all@5 分母为有正向证据且已运行的题。不可答任务交给答案评分，检索非空不等于答错。

pointers.mjs 在隔离 Core 目录走真实权限、50ms 等待和投递入口。每组 12 直接、12 改述、6 相似反例、6 无关、12 关闭。--warm 先预热本地模型和本批索引，不预热题目；与冷测分列。标记 semantic 表示候选来源，是否送达只看 ids，不能将超时想象成命中。留出集只用于冻结后验证，下一轮调参需另建新留出。结果不是问答正确率。

## 个人版与商业版：只在各自得到授权的环境执行

不读取会话库。由获准的数据管理者事先重建、去标识、按可用时间和授权范围筛选历史并保存审批、到期、撤回记录。工具校验字段与边界，不代替实际授权。保留失败、放弃和不用记忆的例子；group 是按客户/项目/近重复聚类后的本地代号，调参与留出不得同组。仅回传汇总；到期或撤回立刻停跑并清除对应本地包。严禁把商业原文、材料、向量或任务包搬入个人环境。

- 每行格式见 test_cohort.py 的虚构 SAMPLE，时间为 Unix 秒。重建 history 只允许早于请求的事实，后续纠正、验收条件只给评审。每组计划 60 条，7 项配额见 bench.QUOTAS。授权标签、项目代号和历史不能出现在汇总。
- `python3 -B evals/memory/cohort.py pack personal cases.jsonl /private/new-pack`（商业环境用 commercial）。调度器只取 schedule，给三臂独立重建只读环境；旧版、新版、关闭记忆均用相同主模型、工具快照、预算和请求。off 历史为空。执行前再次检查实时授权与到期。调度器不把臂名、job 或调参元数据发给模型。审核只看打乱的 job、reference 判据和响应，mapping 仅在评分端使用。
- 交付件由客观测试或独立授权评审打分。每条裁决 JSONL 至少包含 job、model、tools、budget、success；success 为布尔或 null，证据不足标 null。可选布尔 retrieved、delivered、used、repeat、unnecessaryQuestion、recurrence、misuse、memoryUI、unauthorized；数值 firstMs、totalMs、costMicros。客观必要的澄清不是无谓追问。未经授权、撤回后使用、额外记忆提示分别计为风险，不能判成功。
- `python3 -B evals/memory/cohort.py score personal verdicts.jsonl /private/new-pack`。仅配对成功的两臂形成分母；缺失单列，风险另计全部回放。公开问答也可按相同标注用 `bench.py paired lme decisions.jsonl`（加 id、suite、snapshot、arm），不得拿自定义评分对外报官方榜。
