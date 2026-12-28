# Eval Lab 01 · 上下文 × 技能（OCV5-1710）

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
