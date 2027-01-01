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

pointers.mjs 旧模式使用隔离 Core 目录和固定的模拟授权，走本地查找和首发提示入口；不代表真实意图分流。每组 12 直接、12 改述、6 相似反例、6 无关、12 关闭。--warm 先预热本地模型和本批索引，不预热题目；与冷测分列。标记 semantic 表示候选来源，是否送达只看 ids，不能将超时想象成命中。留出集只用于冻结后验证，下一轮调参需另建新留出。结果不是问答正确率。

## 个人版与商业版：只在各自得到授权的环境执行

不读取会话库。由获准的数据管理者事先重建、去标识、按可用时间和授权范围筛选历史并保存审批、到期、撤回记录。工具校验字段与边界，不代替实际授权。保留失败、放弃和不用记忆的例子；group 是按客户/项目/近重复聚类后的本地代号，调参与留出不得同组。仅回传汇总；到期或撤回立刻停跑并清除对应本地包。严禁把商业原文、材料、向量或任务包搬入个人环境。

- 每行格式见 test_cohort.py 的虚构 SAMPLE，时间为 Unix 秒。重建 history 只允许早于请求的事实，后续纠正、验收条件只给评审。每组计划 60 条，7 项配额见 bench.QUOTAS。授权标签、项目代号和历史不能出现在汇总。
- `python3 -B evals/memory/cohort.py pack personal cases.jsonl /private/new-pack`（商业环境用 commercial）。调度器只取 schedule，给三臂独立重建只读环境；旧版、新版、关闭记忆均用相同主模型、工具快照、预算和请求。off 历史为空。执行前再次检查实时授权与到期。调度器不把臂名、job 或调参元数据发给模型。审核只看打乱的 job、reference 判据和响应，mapping 仅在评分端使用。
- 交付件由客观测试或独立授权评审打分。每条裁决 JSONL 至少包含 job、model、tools、budget、success；success 为布尔或 null，证据不足标 null。可选布尔 retrieved、delivered、used、repeat、unnecessaryQuestion、recurrence、misuse、memoryUI、unauthorized；数值 firstMs、totalMs、costMicros。客观必要的澄清不是无谓追问。未经授权、撤回后使用、额外记忆提示分别计为风险，不能判成功。
- `python3 -B evals/memory/cohort.py score personal verdicts.jsonl /private/new-pack`。仅配对成功的两臂形成分母；缺失单列，风险另计全部回放。公开问答也可按相同标注用 `bench.py paired lme decisions.jsonl`（加 id、suite、snapshot、arm），不得拿自定义评分对外报官方榜。

### Memory 5.0：从授权任务到三臂首交盲审

在本机隔离目录运行以下示例，真实数据只在原授权环境处理。每一步都从数据管理者重新确认的 `cases.jsonl` 读取；到期、撤权、任务变化即停，不可用旧导出文件代替实时授权。先运行纯虚构示范：`cd evals/memory && python3 -B -m unittest test_trial.TrialTest.test_synthetic_demo`。示范只验证评分链路，预置回执不代表真实收益。

```sh
# 在 evals/memory 下，condition.json 示例：{"model":"模型与版本","settings":"推理参数快照摘要","tools":"只读工具快照摘要","budget":4096}
python3 -B trial.py prepare personal cases.jsonl /private/pack condition.json
python3 -B trial.py blind personal cases.jsonl /private/pack deliveries.jsonl --out /private/judge.jsonl
python3 -B trial.py score personal cases.jsonl /private/pack verdicts.jsonl
```

1. 独立调度器每次只取一个 `runs/<job>/request.json`，在单独的无网络、只读工具沙箱中重建任务。不同运行隔离历史、索引、缓存和写入；off 禁用全部记忆且历史为空。私有分组、验收条件和调度标识不进提示。脚本只做数据交接，不执行外来命令、不提供沙箱，不能代替执行方隔离与审计。
2. 每条回执：`job`、`binding`（执行器按实际观察的 `{job,arm,input,condition}` 用 `bench.digest` 计算）、`firstAnswer`（首交文本，含必要的脱敏产物证据）、`memoryUI` 和 `unauthorized`。可附前述检索与耗时等字段，`corrections`、`reworks` 分别是本任务要求下纠正次数、返工次数，不包括新增需求；未观测留空或 null，不能把用户沉默计作零。摘要只检测输入漂移，不代替可信执行证明。
3. 评审仅收打乱的 judge 文件（随机 review、请求、判据、首交），回传 `{"review":"…","success":true}`；失败 false，证据不足 null。无产出、需纠正或返工、风险未排除均不能判成功。旧版对新版结果保留，`triples` 仅统计三臂都有明确裁决的同题首交成功数，`missing` 按已打包任务计。两类次数分别使用三臂都有观测的共同子集，并报告样本数；风险仍汇总全部回执。只有脱敏聚合可离开授权环境。

#### 首交可用率与返工

`python3 -B schedule_demo.py` 可离线演练：5 个虚构排程任务 × 3 臂，同一算法按实际输入计算最早可用时段并交付 CSV。示范的 off / old / new 分别只看请求、再看最近一项日程、再看完整日程。独立判分器按当前日历逐分钟复算，并校验 CSV，包含已取消的旧日程。以去掉历史后产物是否改变标注示范中的使用信号，不以是否注入判分。示范只有一次执行，不设追问；这些是测量工具的合成对照，**不是线上模型成绩**。

授权任务沿用上面的 `prepare → blind → score`，保留各 job 原始 request.json 至计分结束，不在回执中另填模型、组别或请求条件。执行器须独立记录真实交付、权限、是否出现记忆界面及同一观察窗内的纠正和返工次数。明确失败未产出填空串，未取得执行回执则缺席。只有实际观察到零次才填 0；关闭臂应明确报告 `retrieved / delivered / used` 三项为 false（这里指记忆行为，不是交付任务）。计分输出：

- `delivery.arms` 区分总任务、缺回执、空答、有答、确认可用、失败、未知；`usableRate` 是可判定样本中首交可用的比例，必须同时报告 assessed 和 unknown。可用要求首答非空、盲审通过、无记忆 UI 或越权、未标记误用、确认零纠正和零返工。缺观察或关闭对照未证实，不能计为通过。
- `delivery.comparisons` 只用三臂都可判定的 matched 个任务，按 off、old 分别报告新方案改善、变差、均通过、均失败和净变化比例；unpaired 单列，不能只看平均值。它衡量交付差异，不直接归因于模型是否采用某条记忆。
- `delivery.burden` 按指标选三臂均有非空交付、次数可观测的同题任务，列明样本数、总次数、受影响任务数、重复发生（≥2 次）任务数。没有共同观察时返回 null。旧 `triples` 保留原盲审口径，不把它当作已证实零返工的首交可用率。

### Memory 5.1：主动记忆是否让任务更好完成

离线演练：在 `evals/memory` 下运行 `python3 -B gain51_demo.py` 和 `python3 -B -m unittest test_gain51`。冻结的 `gain51_cases.jsonl` 有 4 道需回忆、2 道本次指令与历史冲突、2 道无关题，包含旧约定被新规则替代的退化反例。标准工具默认表头为「编号,状态」。示例用最近一条、优先同名、无历史三种**模拟策略**生成 CSV，去掉历史重算产物是否改变，脚本用户逐题检查、每次不符请求一次重做。输出仅用于复验计分，不是实际版本成绩、盲测或达标结论。

实际对比沿用上方 `trial.py prepare → blind → score`，新增以下约定：

1. 在 condition 中增加 `"memoryRevisions":{"old":"5.0@基准提交","new":"5.1@候选提交","off":"候选提交@关闭"}`，替换为真实、非敏感版本标识。调度器按臂选择对应构建并校验实际版本，保留执行凭证；指纹绑定整个条件，但不代替部署证明。题库预先标记 `memoryTarget`：`required` 必须想起指定事实，`conflict` 当前指令优先，`unrelated` 相似但不适用。标签只入评分映射，不给模型；不标则仅进总体。
2. 回执沿用原字段，`repeat` 指同一要求需用户重复说明，`misuse` 指错误采纳。仅在实际核对召回证据与目标一致后填 `relevantRecall:true`，不得用候选非空推断。只在执行证据能确认历史改变了操作或产物时填 `used:true`。盲审只据请求、判据、首交再标 `application`：`correct` 确实体现目标约束，`wrong` 用错约束，`none` 未体现，无法判断用 null。没有反馈不能把任一负担项填为 0/false。
3. `score` 新增 `gain51`。每项分别列三臂共同可判定题数 n 和缺测 unpaired，pairedMean 为相同分母下的比例或每题返工次数。vs.old / vs.off = 新版减对应基准，二元指标用百分点，返工用次/题；relativePct 为相对增减百分数，基准为零时为 null。风险还需看每臂 **allTotal / observed**，不因别臂缺测漏报。trace 记录题库、计划、回执与裁决摘要，原始材料只在本地保留。
4. `overall.firstUsable` 除原严格要求外还须明确没有重复说明和误用；`required.effectiveUse` 还须正确召回、送达、实用证据和盲审正确四项同时成立，分母不是只挑已送达题。`controls` 单列冲突和无关任务的首交与误用。观察目标：相对 5.0 首交 +10 个百分点、重复说明率与每题返工数各下降 30%、必需题正确召回 ≥95%、有效采用 ≥90%、误用 ≤2%。合成、缺测或只凭投递不能宣告达到目标。

5. 空答（含纯空白）有回执时，首交不可用、有效采用失败；召回仍按实际证据判断。明确未召回计失败，无法判断则保留缺测。已观测的重复说明、返工和误用照计，未观测不补零。整份回执缺失仍算缺测。这里的返工统计不同于只看非空交付的 `delivery.burden`。

## 第二批：答题评分与真实本地链路

- `python3 -B evals/memory/persona_control.py "$D/ready-persona/blind.jsonl" "$D/old.hits" "$D/new.hits" > "$D/pred.jsonl"` 运行同一固定词面选择器。选择器看不到金标；对照每个候选方法必须沿用相同输入、主模型/选择器和预算。
- `python3 -B evals/memory/answers.py persona "$D" "$D/pred.jsonl"` 在评分侧核对快照和题号。Persona 的 40 条有确定选项，LongMemEval-V2 的 24 条有规则答案，其余 56 条等待独立判断。规则对照不是官方生成模型成绩。
- `python3 -B -m unittest discover -s evals/memory` 覆盖适配、去泄题、评分、配对与缺测。
- `pg_virtualenv -t node --import tsx evals/memory/checkProof.mjs` 在一次性 PG 集群与临时表验证所有者、聊天项目、助手、删除、归档和改写。已有本地模型时设置 OPENCLAUDE_QMD_MODEL_DIR 并加 `--replay` 可串联真实 HTTP、本地会话库和 E5；身份为测试夹具，不访问任何线上服务。
- `node --import tsx evals/memory/pointers.mjs --holdout2` 新留出 18 对、9+9 负控、18 关闭，共 72 请求。个人版 `--background` 另测按需预热后的下一轮，不能与纯冷启动混报。首次原生库加载不在网关线程上执行。
- `node --import tsx evals/memory/semanticProbe.mjs` 只用相同 18 条虚构材料跑无时限本地语义诊断，不借用正式会话。另有需要明确授权的 Gemini 对照：只允许 SHA 固定的 72 条合成短文本；绝不在 CI 自动运行，不可用它导入个人或商业数据。近邻、筛选、按时送达及任务答对是四个不同指标。

- 本地向量首查：隔离开发树中运行 `OPENCLAUDE_QMD_MODEL_DIR=/path/to/qmd-e5 node --import tsx evals/memory/localReplay.mjs < "$D/ready-persona/blind.jsonl" > "$D/local.hits"`，再用上面的 retrieval、persona_control 和 answers 评分。也可使用 ready-lme。每个历史片段独立模拟为同一已授权用户的会话，以清空的索引与热模型走一次真实 retrieveSessions，包含分页、超时、回退以及末次有效性检查。stderr 输出计数，不是官方得分；语义参与不保证答对。选择器不看排序，因此需同时看证据保留与边界反例。

### 5.1 网关验收（个人版）

- 入口为真实私聊任务；显式记忆查询仍用原路径。内部压缩、只读、委派、群聊、远程执行、当前拒用及暂停不启用新路径。上一个完成任务仅保留本进程同会话、同用户及项目下的一轮主题词，20 分钟后失效；撤权或切换范围不能继承。
- Core 只从当前授权索引取有效的个人偏好、纠正和参考摘要；项目仅取当前 Web 会话在 Master 仍有绑定、正式台账和文件版本相符的条目。自动来源须复核。只提交合规的任务、标题和摘要，不送正文，未确认不补猜。
- Gemini Embedding 2 和强字面候选互补；由一次 Gemini Decision 2 对最多 6 项逐项判断，最多附 3 个不同维度的约束。整个异步读取与首轮准备并行，9 秒上限不改变显式搜索时限。遇到新问题的补查是给执行模型的一次性按需指引，使用既有只读命令；不是读取所有工具结果、伪造消息或自动启动第二个模型回合。
- 提示在引擎提交前才叠加，重试只接受原输入或本轮缩短输入。验证时对照原始用户消息及回放，检查不出现提示、记忆卡片或开关。主服务版本、容器驻留服务和热代际、引擎送达、业务收益分别验收，不能只看主服务健康。
- 日志 `memory_task_recall.selected` 只是准备选择数；`memory_recall_outcome.hintProvided` 需要引擎接收提示，另看 `turnCompleted`。完成回执后 `memory_recall_feedback.constraintMatched` 仅校验能客观识别的格式、行数和单位。纠正与认可只短期微调排序，不写长期记忆；没有后续反馈不是成功。真实任务增益只看上面的同题三臂盲审。
- 隔离回归：`node --import tsx --test packages/gateway/src/__tests__/{taskMemory,taskMemoryRuntime,taskProjectRecall,taskRecallFeedback}.test.ts`（仓库根，Bash）。模型端用合成回包；不能据此断言在线 Gemini 成功率。回退使用前一已验证的网关版本及匹配热代际，不需要回滚表结构或删除记忆。

### 5.1 长期反馈：如何验证跨会话排序

**学习开关**：仅在个人版已开启自动整理、召回有效、本人直接委托下使用。增强整理须有独立授权，才允许 Gemini Decision 2 在后台检查固定的证据标签。总开关或增强授权换代后不复用上一代分数。普通召回、执行中按需补查及原有 20 分钟短期窗口不是本次长期学习开关，不向用户增加提示。

**数据与时效**：先有实际提交和完成回执，才做归因。会话侧 SQLite 表 `memory_task_feedback` 按主体、Agent、渠道、项目、授权代际、会话、交付、记忆版本和任务阶段隔离；只存摘要键、时间、阶段和证据枚举/优先级，不保存问答原文或原始 ID。每范围最多 2048 条，90 天后读时失效、写时清理。跨 Web 会话读取需重新确认来源仍归本人且项目一致；无法确认时跳过，确认删除或迁移时撤回旧记录。其他私聊频道不跨会话主体。变更版本不继承原记录；授权过期不表示已物理抹除所有旧行。

**证据解释**：能核对的格式、金额、行数为弱证据；增强判断支持结论与理由顺序、风险与回滚、检查与发布顺序、来源题名和年份。只发固定命题，不发原文；无法提取、低置信或负例不奖励。采用迹象需至少两份独立会话相互印证；同一交付只计一次，下一轮可明确归因的认可、纠正或具体返工可以替换弱证据。单纯“谢谢”“重做”不计认可或归因负票。证据随时间衰减，优先用户明确表态；只微调已入围候选的排序，不能突破适用性判断或写入记忆正文。

**回归**（仓库根、Bash）：`node --import tsx --test packages/gateway/src/__tests__/{taskFeedbackLedger,taskFeedbackLearning,taskFeedbackJudge,taskMemoryRuntime}.test.ts`。区分 `memory_feedback_evidence`（可归因信号）、`memory_feedback_rank`（非零排序权重）及引擎回执。使用隔离 SQLite、临时本机策略服务及模型替身，不能证明真实任务首交提升。切换线上版本后仍须验证运行入口、授权和聚合信号。回退到上一网关后旧版本不读取新增表，无需删除用户数据。

### 热态连发与跨任务改述
`pointers.mjs --workflow` 加载冻结的工作流题（12 对，12 个负例，12 个关闭对照），不读用户目录。基线和候选用相同数据、相同机器，分别用 `--warm`、`--warm --paced`、`--background --paced`。热态仅预先计算索引而非测试问题；间隔设在请求外，保持投递时限。延迟和实际送达分开看：正例看前三条是否含目标，负例看 ids 是否为空，单列错投和空白。手工案例不是首次完成率。

### 真正的单轮与连续送达对照

`--product` 只接受 SHA-256 冻结的合成 `--holdout2`（72 轮/臂）或 `--workflow`（48 轮/臂）。不开此参数仍是上述旧离线诊断，旧 JSONL 字段不变。新版用隔离 HOME、真实 webchat 私聊策略和权限、Core 读取、首条提示追加；关闭组在临时目录写关闭标记，不手填权限。按同一顺序直问 → 改述，再跑相似、无关和关闭反例。默认两臂，`--arm continuous` 在同一 DM、同一 runner 连续提问；`--arm independent` 每问新 DM、独立 runner。两臂重建排名缓存但共享进程，不比较冷启动耗时。没有 `wantsPersonalRecall` 导出的 #2262 基线按旧策略判断是否等待，输出 `baseline-explicit-only`。未调用主对话模型，不能据此声称答对或一次完成。

```bash
node --import tsx evals/memory/pointers.mjs --product --holdout2
node --conditions=openclaude-precompiled evals/memory/pointers.mjs --compiled --product --workflow --arm independent
# 仅获得该合成集调用授权的受管个人版，显式选择。会消耗 Gemini 配额；不在 CI 跑。
node --import tsx evals/memory/pointers.mjs --product --holdout2 --arm continuous --approved-gemini
```

连续组中，上一轮用户点名的唯一标题可为下一轮语义第一名提供佐证；独立组没有该线索，必须分开报告。普通索引读取最多 350ms，明确重用请求最多 4 秒，均提前完成即返回。默认禁网。云臂只走受管 Gemini Embedding 2，按冻结题文和标题摘要白名单校验发出的文本，不接受自带密钥、题目、路径、预热或改时限参数。实际查询可能由精确匹配、缓存或本地降级完成。stdout 逐轮 JSONL；stderr 每臂分别输出分组汇总。首发时点计数：`attempts` 为曾发起云请求的轮数，`requests/responses/vectors` 为请求数、成功 HTTP 响应数和已返回向量数；`primaryHits/primaryDelivered/primaryCorrect` 是主路径选出、其文件实际送入提示、送入且正确的轮数；`localAttempts` 是进入本地嵌入的轮数。正例看 `ok`（前三含目标）、`blank`（空）、`wrong`（含干扰，可能与命中并存）；负例看 `unwanted`，重试比较 `stable`。只重放首发提示，不等待迟到结果补分。关闭泄漏、重试不一致或获准云臂全程没有返回向量时退出非零，不把本地命中冒充云端验证。

### Memory 5.0：用户没说「按上次」时，首发是否仍送对

产品回放额外接受冻结的 `--natural`（16 对日常任务）及 `--workflow --implicit --arm independent`（12 对工作任务，改述换成不提示使用记忆的委托）。两组分别有 28、30 个负控，含相近、无关和关闭。下面的指令只用于已授权的隔离个人版合成回放，会消耗 Gemini 额度，不在 CI 中执行。

```bash
node --import tsx evals/memory/pointers.mjs --product --natural --arm independent --approved-gemini --decisions
node --import tsx evals/memory/pointers.mjs --product --workflow --implicit --arm independent --approved-gemini --decisions
```

在旧版预编译树使用同一评测脚本与题集，去掉 `--decisions` 并加上 `--compiled` 与 Node 的 `--conditions=openclaude-precompiled`，让旧版按自身能力处理。候选臂显式增加原生 Gemini Decision 2，限冻结任务和摘要，沿用 4 秒首发上限，不单独追加等待时间。`reviews` 计实际发起的决策请求（已含在 `requests` 内），不是成功数；单独报告命中、空白、误投与关闭时的请求。仅验证首发提示，不给重试或迟到结果补分。看过错题后再测是回归结果，不是新盲测；真实任务质量另用上面的三臂首交盲审。

### 同项目续做：找对工单和原件
`node --import tsx evals/memory/resume.mjs` 使用临时 HOME、内存任务板、本地回环 HTTP 证明夹具和磁盘文件，比较最终输入中的编号或原件路径。9 个正例和 12 个负例覆盖最新干扰项、已完成、阻塞、同名、多版本、附件优先、移出项目、禁用和内容替换。测试文件是校验用的合成字节，不评估多模态内容理解。旧版可在旧树的 `evals/memory` 目录以 `node --import tsx --input-type=module - --baseline < /path/to/new/evals/memory/resume.mjs` 回放相同题目并记录错项；新版不传 `--baseline`，任一错项都会失败。已编译树可传 `--compiled` 并使用预编译入口。结果不等于真实任务一次完成率。

### 首发前的传输证据

仅 `pointers.mjs --product` 的已授权 Gemini 合成臂增加计数，包含嵌入和决策请求。首发时 `requests` 等于成功响应 `responses`、非成功响应（`http3xx/http4xx/http5xx/httpOther`）、明确超时 `timeouts`、取消 `aborts`、Fetch 网络类异常 `networkErrors`、其余异常 `otherErrors` 和仍在等待 HTTP 响应的 `pending` 之和。单独的 `AbortError` 可能来自取消或计时器，不推断为超时。响应计数不代表已拿到向量或送对记忆。

`http429` 是 `http4xx` 的子集；`retryAfter` 和 `rateRetryAfter` 分别统计全部响应和 429 中包含 Retry-After 的次数，不记录头值，也不代表已执行重试。无对应证据不能把缺失响应归因于限流。离线检查：`node --test evals/memory/pointerTransport.test.mjs`。在旧树复测时将 `pointerTransport.mjs` 与评测脚本一起复制。
