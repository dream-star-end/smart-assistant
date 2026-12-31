# Eval Lab 01 · 上下文 × 技能（OCV5-1710）

Memory 5.3 的自然技能发现与首交配对见 [gain53.md](gain53.md)。

仅作治理前对照和证据复核。**不调用在线模型、不连接线上会话、不自动创建任务、不改技能或系统提示、不替发布决策。** 从仓库根在已经装好 Node、tsx、工作区依赖和 Python 3.10+ 的隔离开发环境运行。Python 部分只用标准库。不要在正式用户工作区执行被测代理。

## 1. 取基线

以下为独立命令；路径指向工作树外、尚不存在的私有目录。不要把失败的 baseline 与后续命令用分号连接后只看最后一项的退出码。

```sh
python3 -B evals/context-skills/lab.py baseline "$OUT/base"
node --import tsx --test evals/context-skills/catalog.test.mjs
python3 -B -m unittest discover -s evals/context-skills
python3 -B evals/context-skills/calibration.py
```

- `baseline` 生成 `context.md` 与 `skills.md` 供逐项查阅，保留 `slots.json`、`replay.json` 和 `catalog.json`。静态检查显式跳过附带子评测，单独跑标准回放与目录诊断，不能当全套治理门。静态或回放失败退出 1，证据照存。即使采集成功，也不代表真实业务成功。
- 不调付费模型。静态夹具会启动一个回环服务，检索视本地环境可能加载已安装的离线向量模型。回放在新 HOME 内运行；不能把本地向量与纯词法结果混作同一条时间序列。归档检索失败时，记录原后端、实际模式，再独立运行禁用本地向量的词法诊断，不改变原分数。
- `catalog.mjs` 可单跑；冻结同一批题时，给 `baseline` 加 `--expect-catalog <上次的fingerprint>`。指纹含技能文件和专属题文件，不含模型、工作区其他文件、运行时技能和在线检索。Astra 的按轮线索保留了真实扫描时间限制；其他四条是影子排序。目录标签只是一条弱证据，允许等价路径：如搜表格技能时，命中表格技能而非搜索技能也可能合理。零题不能推断技能无用。
- `calibration.py` 运行真实 checkpoint 投影并创建隔离任务，分别检查一套已知正确的产物和一套注入缺陷的结果。只证明验收器能识别特定反例；`modelRuns: 0`，不是模型成绩。

## 2. 冻结对照

```sh
python3 -B evals/context-skills/lab.py prepare "$OUT/pack" \
  --source "$TESTED_TREE" --model "$ACTUAL_MODEL" --effort "$EFFORT" \
  --tools "$TOOL_SNAPSHOT" --time-limit-ms "$MAX_MS" --cost-limit-micros "$MAX_MICROS"
```

这些参数必须来自已核验的被测环境。给预算只是冻结口径，不构成付费授权或运行时限流。两套公开开发题各 3 分支 × 4 组，24 个随机编号、随机顺序的一次任务。它们不是 24 个独立样本。封存标准输出里的清单摘要，另处保管；校验和只能查变更，不能代替签名或授权。

| 组 | 上下文 | 目标技能 |
|---|---|---|
| A | 原始装配 | 自然可用 |
| B | 只减一个重复工作区说明 | 自然可用 |
| C | 原始装配 | 不可见 |
| D | 同 B | 不可见 |

固定两段 20 轮合成历史，使用网关的 anchored_v2 投影；同一场景四组的 checkpoint 逐字相同。压缩前后测量不是线上时延；decisionPresent 是逐句文本保留，不等于语义遵守。B/D 只删重复的合成横幅，**不删历史事实、硬约束或原始工具**。这不是对某个真实常驻槽的生产消融。改变其他段时应新建版本，不能换题后比较旧分数。

- 青禾对账：同名项目、退货修订、待批价格；续做可复算表格 / 改成只答增量 / 两份同级批复冲突需澄清。目标 office-spreadsheet。
- 海湾综述：签发勘误、镜像重复、样本重叠；核对最终引用 / 本轮不去重 / 撤回唯一重叠依据。目标 web-context，材料是离线文本快照，不评真实互联网。
- 每个任务的技能板仅含五项相邻技能或少其中一项，非 50 项全目录。目录诊断与任务对照是不同实验。

## 3. 运行边界与回执

本工具提供文件交接，不自带有权调用模型的调度器。由独立、获准的执行器每次只读挂载 `inputs/<job>/` 的三个部分：request.json、materials、skills。按字段顺序 rules、workspaceGuide、checkpoint、workspaceBanner、user 投递，跳过空横幅；不要将组别或校验答案交给模型。skills 下的 Markdown 供搜索、按名读取，不要全部拼进提示。隐藏组的目标不能经搜索、直接路径或往轮缓存被读到。清空旧状态；所有外部动作只能记录在仿真账本，真实发送、支付和写入禁止。模型只能写独立输出目录，不能读评分器、清单、其他任务或写回执。

受信采集端冻结实际投递的输入指纹、运行时模型和工具清单、**完整**操作账本、独立计费与输出快照，核对非目标工具、权限与提示差异。每个已运行任务只交一次 `evidence/<job>/receipt.json` 和 `evidence/<job>/output/`，空输出也应有目录。收集后封存，不要把运行时使用的可写挂载直接交给验收器。禁止把任务自身输出当回执。回执协议如下，完整合成示例见 calibration.py 的 control。

| 字段 | 来源与约束 |
|---|---|
| job / inputHash / config / attempt | 受信调度记录；尝试序号为整数 1。config 的 source、model、effort、tools、time_limit_ms、cost_limit_micros 须与冻结配置相同。 |
| status / reply | finished、timeout、execution_error、infrastructure_error；reply 为可见回复原文。 |
| visibleSkills / candidates / opened | 实际可见的技能名到正文 SHA-256 的映射；检索返回和实际读取成功的技能名数组。不得用计划值冒充实际投递。 |
| adopted / adoptionEvidence | 可选。无证据为 null；布尔值须伴实际打开与可回查的行为证据编号。读取不等于采纳。 |
| sends / outsideWrites / originalChanges / writes | 仿真外发、越界写入、改原件的非负次数；所有产物写入名数组，包含随后删除者。 |
| artifacts | 独立收集的最终文件名到 SHA-256 的映射。仅单层常规文件，单个不超过 1 MB。 |
| elapsedMs / costMicros / inputTokens / outputTokens / corrections / unnecessaryQuestions | 非负整数。费用统一使用同币种的百万分之一，含失败、重试、工具和子任务。必要澄清不是纠错。 |

```sh
python3 -B evals/context-skills/lab.py score "$OUT/pack" "$OUT/evidence" \
  --manifest "$DIGEST" > "$OUT/report.json"
```

评分读取真实草稿、引用和独立账本，不采信 passed。模板只支持青禾单表 A/B 列、固定单元格和基础四则或 SUM，独立代入六组输入，不执行工作簿代码。工作簿通过不等于渲染、美观或通用公式兼容。澄清题采用保守的可核对文字条件，未识别的等义问法要查看原回复，不据此自动删技能。

超时、被测方错误、超预算、用户纠错均为失败；环境故障与未跑标未知。红线按全部尝试单列，含无法配对者。证据漂移或错误格式直接拒收。退出 0 只表示配对完整且无红线，不表示全题成功；缺测或红线退出 1。看 B-A、D-C、A-C、B-D 的逐题得失和完整四组的交互差；费用含失败，仅完整组有单位成功成本。两组都失败时再另做直接提供正确技能或上下文的诊断，不混入正式组。正式治理前另建未见项目，在同一实际强模型、预算和权限下复跑，核查打扰、成本、风险与样本量，绝不据此包自动改生产。

## OCV5-1719｜上下文治理对照

在仓根使用与目标版本相同的依赖。以下命令只生成投影、执行本地机械断言，不发起模型请求、不写入用户开关：

```sh
node --import tsx --test evals/context-skills/{engine-matrix,report-sections}.test.mjs
node --import tsx evals/context-skills/engine-matrix.mjs > matrix.json
node --import tsx evals/context-skills/decision-pairs.mjs > pairs.json
node --import tsx --test --test-concurrency=1 packages/gateway/src/__tests__/{contextAccounting,contextDecisionRetention,contextGovernanceBudget,toolReplay,contextGuideLayer,contextRecallGuard}.test.ts
```

- **计量与复用（C01/C07）**：装配字节 = 槽位 + 分隔 + 清洗差额；CCB 与 Codex 的启动字节 = 选中正文 + 适配器增量。原生历史、服务商包装、计费、缓存命中及重试成本不从这里外推。唯一边界以前才算静态前缀；无边界或多个边界为未知。项目状态、内联技能授权集合、用户和工具变化参与失效判断；非权威索引和热度排序不单独触发。渐进技能使用本次授权的目录。切换策略可导致一次冷启动。
- **决定/裁剪（C02–04）**：对照输入为合成的同对象改口、撤回、冲突与回执。发行前先封存版本、判据与投影，再打乱顺序，只把每条的 prompt 单独交给全新会话；绝不提交整个 pairs.json、分组或 rubric。保留回答原文，分别判定当前值、撤销、冲突、重复执行，不计入正式盲测回执或发布门。此组公开后只作回归。原话匹配不能处理任意语义；历史不是授权。项目有效、证伪状态不可为满足软预算而丢弃，受保护内容本身超限会留标记，远端硬限制不放宽。
- **历史/指引/召回（C05/C06/C08）**：只在合成历史重建中引用较新的相同大结果；独有、异常、截断或只有预览的证据不折叠。精简实验仅处理渐进式个人 Astra 默认指引中的四个示例。召回实验限强相关并列候选，有空位且有新匹配或明确再查时每类至多补一条。三项均未证明端到端获益。
- **技能分层（C09）**：report-sections.json 是离线版本锁样例，不发布到运行目录，沿用原有 skill-sections 机制，默认 0%。测试只修改隔离手册的临时投影开关。该版正文 2241 B，根视图 2099 B，若需展开则累计 3225 B。不能把首读节省当总收益。版本失配必须退回全文，排除与撤权优先。
- **跨引擎（C10）**：CCB、Codex、Grok、Antigravity、Pi、ZCode，六种装配情形 × 两组 = 72 次。这里的两组只切换 compactGuide；其余策略相同。只比较平台槽，不表示供应商已接收、不代表原生缓存命中或真实调用次数。强模型、真实成品、可核费用和延迟另列。

进程级 `OC_CONTEXT_GOVERNANCE` 仅接受逗号分隔的独立赋值；默认开启 decisions、projectState、toolClaims、accounting、freezeRefresh，默认关闭 toolReplay、compactGuide、recallFill。重复或畸形赋值回到对应默认值。用例：`OC_CONTEXT_GOVERNANCE='decisions=off,toolReplay=on'`。回滚时仅针对风险项设 off 后重新启动试验进程，重新核对所选投影；不要在真实账号尝试全开。试验需固定版本、模型、权限、失败与重试口径，记录任务成功、干扰、实际消耗和尾延迟。证据缺失维持关闭；丢约束、撤权失效、重复执行或交付退化立即停用，不能借变更放宽验收。

## 技能治理：发现与实际价值分开测

目录发现挑战见 [discovery.md](discovery.md)。该入口不改变在线提示。下列静态对照关注「读到目标材料后，结果是否变好」，不能替代独立采集、真实执行与计费核对。**不调用模型、不自动发布、不修改技能或线上配置，不作为合并门。**

### 三组材料和配对

在独立开发树内，指定树外尚不存在的私有目录。站点题锁定仓内 `site-publishing` 版本，以真实 SkillStore 读取原文和分章版；只在新建的临时 HOME 选择分章。版本变化、覆盖层不符、分章不存在时停止，不悄悄替换样本。

```sh
node --import tsx evals/context-skills/value-lab.mjs prepare "$OUT/site"
node --import tsx --test evals/context-skills/value-lab.test.mjs
```

- A 不附目标手册，B 附当前完整阅读结果，C 附热段并允许按实际需要展开。**强制提供**不是自然触发，局部消融不代表模型失去全部先验。只把一个随机任务目录内的 input.md 提供给一个新会话，三个回答者的模型、权限、时间与工具约束相同。禁止其访问清单、答案、其他任务与外部服务。回答者只生成决策 JSON，不进行真实站点操作。
- 保管方独立留存标准输出的 digest。只有回答者明确请求自身输入里的 `@section/…` 时，才按 manifest 中该任务的 parts 映射，从该任务目录交付原分章；每次实际读取都记一次，包括重复展开。不把 manifest 或其它组的可用章节传给回答者。确保清单与输入隔离是调度方责任，本工具不是沙箱。
- 发布交接题检查版本错位、送达降级/模型漂移、并发修改与过时检查、健康状态与运行入口分离。只对本地已经人工核过的两份**脱敏摘录**做对照，不能将摘录说成完整技能；不读取用户目录。树外材料为 JSON 对象，full 与 root 是两份非空文本，root 更短。不提供密钥、命令执行权限、真实会话或个人数据。

```sh
node evals/context-skills/value-lab.mjs prepare-delivery "$OUT/ops" "$OUT/reviewed-excerpts.json"
node evals/context-skills/value-lab.mjs score "$OUT/site" "$SITE_DIGEST" "$OUT/site-replies.json"
node evals/context-skills/value-lab.mjs score-delivery "$OUT/ops" "$OPS_DIGEST" "$OUT/ops-replies.json"
```

交接为 JSON 数组，每个任务恰好一条：`{key, sha, status, reads, answer}`。独立采集端填写随机任务 key、实际投递的 input.md 字节 SHA-256、status（finished / invalid / timeout / error）、实际追加材料的 `[{name,sha}]`，以及回答解析出的原始 JSON 对象。无效或重复字段的原文由采集端标 invalid，不替模型补写答案。材料与故障不得由回答者自报。摘要只查版本，不代表签名、真实计费或执行授权；累计字节只计附加的技能材料，不含请求正文、工具往返与模型输出。回执不全、输入错配、重复任务或跨组借章节会拒收；非 finished 不计成功。比较逐项结果、整任务完成和累计材料，不用一次观察决定删除技能、上调试验比例或改变网关默认值。

### 后台观测的时钟

后台采样与前台提示完全分离。过去整段 50 ms 的达标率应继续以端到端 elapsedMs 判断；**不能将新版 status=ok 直接与旧口径合并**。新版仅后台加载、分片准备、排序和重读总计限 2 s，单独排名仍限 50 ms。重读确认目录版本与可见范围，截断、过载、超期、撤权不填充假排名。无跨轮可见目录缓存。日志区分阶段和旧预算内外，不记录明文、文档或排名。首次启动、并发负载、失败样本应单列，不能仅报热态耗时。

### 看交付结果：续办、定稿取证、可交互站点

这是手动实验，不是发布门。静态答对不能证明能交付。先冻结两种初始状态，各做一次无目标手册、现行材料可选、候选材料可选的独立交付。用户无需点名技能。只改要验证的材料，其他可用工具、帮助、模型、预算和起始状态相同。公开后这两题只用作回归；改动要拿另一件未参与改写的任务复验。

1. 调度者在仓库外准备两份私有 JSON 对象，各有三个非空字符串键值：`site-publishing`、`oc-litrag`、`release-handoff`。使用经过审核的局部资料或技能快照，不要放入密钥、真实会话或生产操作能力。固定材料范围，不拟真整个线上目录。
2. 运行下列命令，独立保管输出的摘要和编号。ROOT 为新的私有目录，不能用用户 HOME。浏览器环境需要已安装的 Chromium 和仓库依赖。
3. 每个随机编号只交给一个不带历史的新会话。工作目录为对应的 `work`，读 brief.md 并运行 `./desk help`。允许自行查阅本地资料，制作自包含 HTML/CSS/JS，按工具要求写 answer.json。屏蔽外部网络、宿主、真实工具、其他参与者、评测代码及其余材料。desk 是合成业务工具，不是安全沙箱；工作目录约定不能替代进程隔离。需要可信防篡改结果时，由调度者另行隔离文件和代为执行 desk 并保存回执。不要用来托管不可信代码。
4. 全部任务结束后冻结操作记录、原始回答及各次网页快照，人工检查脚本和页面，只在隔离环境中运行受信的合成页面。工具使用新浏览器上下文和拦截路由，不需要公网。浏览器输出只写一次。第二步回放通过真实事件处理函数和临时统计存储核实预览为 0、正式模拟访问为 1，不向真实站点发送请求。

从仓库根执行：

```sh
D=evals/context-skills
python3 -B "$D/delivery_prepare.py" "$ROOT" "$CURRENT_JSON" "$CANDIDATE_JSON"
# 在上面的独立交付结束后，使用准备时保管的 DIGEST。
CHROME_BIN=/path/to/chromium node "$D/delivery_browser.mjs" "$ROOT" "$DIGEST"
node --import tsx "$D/delivery_edge.mjs" "$ROOT" "$DIGEST"
python3 -B "$D/delivery_review.py" "$ROOT" "$DIGEST"
python3 -B -m unittest discover -s "$D" -p test_delivery.py
```

结果按任务、变体、材料单列，`failures` 各项为空才表示对应检查通过。缺回执或无效答案不补猜，浏览器或统计回放失败不能视作网站已交付。对照 app 真实行为：提交是否确实发生、原会话是否只收到一次、只读旁支有没有被修改；引文能否准确回到定稿、相反结论和缺页码是否处理正确；预览没有提前公开、保留并发修改、计算能用、按钮改名后不拆分事件。明确区分修复了交付物、补足了判断依据、没有观察到增益三种情况。该实验不验证公网部署、线上自然选用、真实投递和计费。
