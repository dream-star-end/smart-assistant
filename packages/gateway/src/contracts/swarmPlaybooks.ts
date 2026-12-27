import type { SwarmMemberRole, SwarmPlaybookCategory, SwarmPlaybookId } from '@openclaude/protocol'

// ── 高阶剧本库(8 套内置工程/科研/决策/产品默认模板) ───────────────────────────

export interface SwarmPlaybookRoleSpec {
  name: string;
  role: SwarmMemberRole;
  workspace: "inherit" | "share" | "branch";
  responsibility: string;
  readOnly?: boolean;
}

export interface SwarmPlaybookTemplate {
  id: SwarmPlaybookId;
  title: string;
  aliases: readonly string[];
  category: SwarmPlaybookCategory;
  summary: string;
  channels: readonly { name: string; topic: string }[];
  roles: readonly SwarmPlaybookRoleSpec[];
  workflow: readonly string[];
  guardrails: readonly string[];
}

export const SWARM_PLAYBOOK_TEMPLATES: readonly SwarmPlaybookTemplate[] = Object.freeze([
  {
    id: "parallel-impl-verify",
    title: "并行实现+验收",
    aliases: ["并行实现", "impl-verify", "parallel-impl", "并行开发验收"],
    category: "engineering",
    summary: "将功能拆分为零冲突文件所有权的并行开发切片，去中心化 P2P 交接，并配独立验收/预整合角色完成类型与单测闭环。",
    channels: [
      { name: "main", topic: "任务切分、接口契约、交付汇总与最终结论（禁过程刷屏）" },
      { name: "impl", topic: "各切片接口契约与并行实现进度（P2P 交接）" },
      { name: "verify", topic: "分支预合并、独立回归测试、边界审查与缺陷追踪" },
    ],
    roles: [
      { name: "coordinator", role: "coordinator", workspace: "inherit", responsibility: "仅做最小边界切分与接口契约约定即发车，不亲手编码/串行消化过程讨论；收尾终审预整合结果并统一 commit/push。" },
      { name: "worker-a", role: "worker", workspace: "share", responsibility: "负责核心模块切片 A 实现及对应单元测试，严禁越界修改他人文件；完工后在 #verify 直接 @verifier 交接并附贴号 #seq（勿 CC @coordinator）。" },
      { name: "worker-b", role: "worker", workspace: "share", responsibility: "负责外围/集成切片 B 实现及对应单元测试，严禁越界修改他人文件；完工后在 #verify 直接 @verifier 交接并附贴号 #seq（勿 CC @coordinator）。" },
      { name: "verifier", role: "verifier", workspace: "inherit", readOnly: true, responsibility: "独立只读复核代码差异、运行触碰范围目标单测与类型检查（多分支收口时可由 coordinator 另派 integrator 预合并后验收；仅做功能自测核验，不替代 T2 跨家族独立审计），发现阻断问题直接 @原作者 返修（限 1 轮复核收口），全绿后一次 @coordinator [done]。" },
    ],
    workflow: [
      "1. @coordinator 发布最小接口契约、零交集文件所有权清单与下游交接链至 @all（本地原生蜂群需复用已读上下文可传 fork:\"coordinator\"，远端蜂群用自包含 brief + 贴号 #seq）。",
      "2. @worker-a 与 @worker-b 在 #impl 独立 worktree 并行实现并自测（重探索可自带快档 helper），完成后直接 @verifier 交接（不抄送 @coordinator）。",
      "3. @verifier 独立跑触碰范围目标单测、类型检查与边界复核，发现阻断问题直接点名对应 @worker P2P 返修（限 1 轮复核收口）；多分支收口可派专职 @integrator 先预合并解冲突再验收。",
      "4. 验收全绿后由 @verifier（或 @integrator）一次性 @coordinator [done]（附贴号 #seq），@coordinator 终审合入、kill 成员、统一 push 并收口。",
    ],
    guardrails: [
      "严格文件所有权隔离，禁止两名写手编辑同一文件。",
      "去中心化 P2P 交接：@name 仅唤醒下一环节负责人，严禁将 @coordinator 当抄送（CC）；引用前文一律写贴号 #seq。",
      "验收员保持只读，不代改业务代码；发现缺陷必须由原作者修复并复测。",
    ],
  },
  {
    id: "multi-source-lit-verify",
    title: "多源文献深研+核验",
    aliases: ["文献深研", "lit-verify", "research-lit", "多源文献核验"],
    category: "research",
    summary: "多库并行检索、权威原文 Span 证据抽取与独立引用防幻觉核验（fail-closed）三段流水线。",
    channels: [
      { name: "main", topic: "研究问题定义、综述合成与最终交付" },
      { name: "search", topic: "OpenAlex / Crossref / arXiv / PubMed 多源去重检索" },
      { name: "evidence", topic: "原文 Span 定位、逐字 Quote 抽取与撤稿核验" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        responsibility: "拆解研究子问题、汇总已核验论断并起草带规范角标的研究报告。",
      },
      {
        name: "lit-scout",
        role: "worker",
        workspace: "inherit",
        readOnly: true,
        responsibility: "跨 OpenAlex / Crossref / arXiv / PubMed 检索去重，输出候选文献清单与 OA 链接。",
      },
      {
        name: "evidence-analyst",
        role: "worker",
        workspace: "inherit",
        readOnly: true,
        responsibility: "从已入库权威文档抽取 verbatim quote 与 spanId/页码证据链，不编造引文。",
      },
      {
        name: "fact-verifier",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "独立复核 DOI/arXiv 真实性、撤稿状态及论断对原文 span 的忠实度（fail-closed）。",
      },
    ],
    workflow: [
      "1. @coordinator 划定检索时间窗、关键词与核心研究问题。",
      "2. @lit-scout 完成多源检索与去重并导入文献库，交接 @evidence-analyst。",
      "3. @evidence-analyst 按原文 span 整理逐字证据表与正反方结论，交接 @fact-verifier。",
      "4. @fact-verifier 执行引用与撤稿核验，将未接地论断标为 unsupported/unchecked，交 @coordinator 终稿。",
    ],
    guardrails: [
      "遵循 quote-first 红线：所有关键定量论断必须绑定真实 docId + spanId。",
      "遇到撤稿或无法验证标识符的文献必须 fail-closed 标记，禁止静默通过。",
    ],
  },
  {
    id: "arch-deep-audit",
    title: "架构深度体检",
    aliases: ["架构体检", "arch-audit", "deep-audit", "架构审查"],
    category: "engineering",
    summary: "只读多维度并行体检：模块边界/债、安全鉴权/越界、性能热路径/内存泄漏三线审计并分级输出。",
    channels: [
      { name: "main", topic: "体检范围、P0/P1/P2 汇总与整改路线图" },
      { name: "audit", topic: "各维度取证路径、代码行号与交叉验证" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        readOnly: true,
        responsibility: "划定审计范围、合并去重三线发现、按 P0/P1/P2 严重度排序并给出可落地修复计划。",
      },
      {
        name: "boundary-auditor",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "审计包边界、循环依赖、大文件膨胀、契约漂移与向后兼容性。",
      },
      {
        name: "security-auditor",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "审计鉴权/租户隔离、路径越界与符号链接攻击、命令/SQL 注入与敏感信息泄漏。",
      },
      {
        name: "perf-auditor",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "审计事件循环阻塞、大文件全量读、缓存失效/泄漏、并发锁竞争与长尾超时。",
      },
    ],
    workflow: [
      "1. @coordinator 指定目标子系统、基线分支与重点风险假设。",
      "2. 三名审计员完全只读并行取证，每条发现必须附具体文件路径、行号与复现机理。",
      "3. 互审去重，剔除误报并确认严重度分级（P0 阻断 / P1 高危 / P2 改进）。",
      "4. @coordinator 输出结构化体检报告与分阶段整改清单。",
    ],
    guardrails: [
      "全员严格只读，体检期间不修改任何仓库源码。",
      "零猜测原则：每条缺陷必须有直接代码行号或实测证据支撑。",
    ],
  },
  {
    id: "multi-option-review",
    title: "多方案对抗与圆桌评审",
    aliases: ["方案评审", "多方案评审", "option-review", "rfc-review", "架构选型", "council", "圆桌评审"],
    category: "decision",
    summary: "稳健渐进派、架构重构派与红队反方独立盲答对抗，结合跨家族五段分歧对比产出量化决策矩阵与强制回滚预案。",
    channels: [
      { name: "main", topic: "决策背景、跨家族五段对比、量化决策矩阵与最终选型及回滚预案" },
      { name: "debate", topic: "双提案独立盲答与红队质询交锋" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        readOnly: true,
        responsibility: "定义评判维度与硬约束，主持双提案独立盲答与红队质询，按跨家族五段对比（共识/矛盾/部分覆盖/独有洞见/盲点）收敛形成量化决策矩阵、最终推荐与强制回滚预案。",
      },
      {
        name: "proposer-conservative",
        role: "worker",
        workspace: "inherit",
        readOnly: true,
        responsibility: "独立盲答提出低风险、最小改动、高向后兼容性的渐进方案，给出工期、收益与灰度回滚步骤，首轮严禁参考另一提案。",
      },
      {
        name: "proposer-radical",
        role: "worker",
        workspace: "inherit",
        readOnly: true,
        responsibility: "独立盲答提出面向长期演进的根治/重构方案，量化架构红利、迁移成本与回退开关，首轮严禁参考另一提案。",
      },
      {
        name: "devil-advocate",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "担任红队反方与跨家族对比审查员：逐一拆解双提案的隐含假设、边界故障、运维与回滚成本，输出「共识/矛盾/部分覆盖/独有洞见/盲点」五段对比。",
      },
    ],
    workflow: [
      "1. @coordinator 发布问题背景、硬约束条件与评分维度（风险/工期/维护性/可回滚性），明确首轮双提案独立盲答规则。",
      "2. @proposer-conservative 与 @proposer-radical 并行开展双提案独立盲答防锚定（互不参考对方输出），各自给出方案架构、收益、风险与回退路径。",
      "3. @devil-advocate 针对双提案发起结构化红队质询，按跨家族五段对比（共识/矛盾/部分覆盖/独有洞见/盲点）拆解分歧并指出最致命失效模式。",
      "4. @coordinator 综合五段对比与质询结果，产出量化决策矩阵、推荐选项、明确的不选理由与强制回滚预案（含触发阈值与可执行回退步骤）。",
    ],
    guardrails: [
      "双提案阶段强制独立盲答防锚定，严禁提前参考或照抄对方方案导致过早趋同。",
      "对比收敛必须完整覆盖跨家族五段对比（共识/矛盾/部分覆盖/独有洞见/盲点），严禁把矛盾分歧抹平成单一结论。",
      "全员严格只读，评审期间不修改仓库源码；最终推荐必须附带明确的不选理由与可验证的强制回滚预案。",
    ],
  },
  {
    id: "research-write-review-revise",
    title: "论文写作+盲审+批判修订",
    aliases: [
      "写审修",
      "write-review-revise",
      "论文盲审修订",
      "科研双版修订",
    ],
    category: "research",
    summary:
      "跨强模型主笔撰稿（metrics.json 单源绑定 + 静态预检）、保真双盲审稿（oc-docx extract --latex）与跨轮裁决账本 P0 收敛放行闭环，最终交付干净版 + Word 标黄 Diff 修订双版与去 AI 味体检报告。",
    channels: [
      { name: "main", topic: "选题范围、P0 收敛闸门结论与双版 DOCX 交付清单" },
      { name: "draft", topic: "初稿撰写、metrics.json 单源数值绑定、oc-cite 引用接地与 oc-docx check 静态预检" },
      { name: "review", topic: "保真读稿盲审、decision-ledger 裁决账本与 P0/P1/P2 收敛核验" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        responsibility: "明确投稿体裁与引用格式（GB/T 7714/APA/IEEE/Nature），统筹写→静态预检→盲审→批判修订节奏，运行 `oc-review collate --ledger /home/agent/.openclaude/generated/review-<ts>/decision-ledger.json` 执行 P0 归零收敛闸门并核验收口双版产物。",
      },
      {
        name: "author-writer",
        role: "worker",
        workspace: "share",
        responsibility: "基于已入库权威文献撰写初稿（强制 oc-cite 校验、A/B 证据分级与 `metrics.json` 单源数值绑定），通过 `oc-docx check --expect-formulas` 静态预检后产出基准稿 base.docx。",
      },
      {
        name: "blind-reviewer",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "独立只读盲审：先用 `oc-docx extract --latex` 保真读稿（大稿按 `--toc`/`--section` 分片读，防丢公式/炸链），按 P0（数学物理/代码数值/引文/硬矛盾）与 P1/P2（论证与风格）硬分级输出结构化评审 JSON。",
      },
      {
        name: "revision-editor",
        role: "worker",
        workspace: "share",
        responsibility: "逐条回应审稿意见完成批判修订，已采纳或带证据驳回条目写入会话独立账本 `/home/agent/.openclaude/generated/review-<ts>/decision-ledger.json`（`oc-review ledger record`）防跨轮翻案，过 `oc-docx check --expect-formulas`、`oc-docx diff` 生成干净版+标黄修订双版并通过 `oc-stylecheck` 门禁。",
      },
    ],
    workflow: [
      "1. @coordinator 划定论文结构、目标期刊引用规范与去 AI 味风格基线，并执行 `oc-review ledger init --file /home/agent/.openclaude/generated/review-<ts>/decision-ledger.json` 初始化本次评审独立的跨轮裁决账本。",
      "2. @author-writer 完成初稿并绑定 `metrics.json` 单源实验数值，经 `oc-cite` 核验引文与 A/B 级证据、过 `oc-docx check --expect-formulas` 静态预检后导出 base.docx 交接 @blind-reviewer。",
      "3. @blind-reviewer 严格只读执行独立盲审：用 `oc-docx extract --latex`（大稿先 `--toc` 再 `--section` 分片）保真读稿，按 P0/P1/P2 分级输出结构化评审 JSON 交接汇总。",
      "4. @coordinator 汇总多模型评审执行 `oc-review collate --dir <dir> --ledger /home/agent/.openclaude/generated/review-<ts>/decision-ledger.json` 检查收敛闸门；若有活跃 P0，由 @revision-editor 逐条批判修订并把已采纳/带证据驳回条文记入该账本。",
      "5. @revision-editor 产出 revised.docx 后强制通过 `oc-docx check --expect-formulas`（零残余占位符、交叉引用闭环、OMML 零乱码、渲染行尾标点无丢失）、`oc-docx diff` 双版交付与 `oc-stylecheck` 门禁；复核达 `gate.status === PASS_READY`（活跃 P0=0）即收敛交付。",
    ],
    guardrails: [
      "严格执行 quote-first、A/B 级证据分级（A=本地全文逐字核验，B=仅摘要/题录元数据）与 `metrics.json` 单源数值绑定，禁止臆造引文或手抄篡改实验数据。",
      "审稿前必须用 `oc-docx extract --latex` 保真读稿（大稿按 `--toc`/`--section` 分片读），严禁裸抽纯文本丢公式或超长原文直接塞入上下文。",
      "初稿与修订稿均须强制过 `oc-docx check --expect-formulas`（拦截残余占位符、断号交叉引用、OMML 乱码与渲染行尾标点丢失）、`oc-docx diff` 双版核验与 `oc-stylecheck` 去 AI 味扫描。",
      "盲审员保持只读且不与主笔串通；多轮汇总必须经 `oc-review collate --ledger /home/agent/.openclaude/generated/review-<ts>/decision-ledger.json` 执行 P0 归零收敛闸门——已带证据驳回/采纳意见写入会话独立账本防 Flip-Flop，P0=0（PASS_READY）即收敛交付，禁止为交差无休止拉锯挑刺。",
    ],
  },
  {
    id: "research-controlled-exp-loop",
    title: "受控实验循环（防刷分）",
    aliases: [
      "受控实验",
      "controlled-exp",
      "exp-loop",
      "防刷分实验循环",
    ],
    category: "research",
    summary:
      "锁定评测集与评判脚本防 Reward Hacking，按「假设→单变量改动→复现实验→独立锁评测审计」闭环推进受控实验迭代。",
    channels: [
      { name: "main", topic: "研究假设、基线指标与最终实验结论" },
      { name: "experiment", topic: "单变量改动记录、随机种子与实验原始输出" },
      { name: "eval-audit", topic: "评测集哈希锁校验、统计显著性与消融复核" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        responsibility: "制定研究假设与评测锁定清单，记录每轮迭代指标账本，基于统计证据决定继续、回退或收敛交付。",
      },
      {
        name: "exp-engineer",
        role: "worker",
        workspace: "share",
        responsibility: "在严格不改动锁定评测代码/测试集的前提下，每轮仅执行一个明确假设驱动的单变量实验改动并保留完整运行日志。",
      },
      {
        name: "eval-guardian",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility: "独立只读守护评测完整性：校验评测脚本/测试集哈希零篡改、排查数据泄漏与过拟合刷分（Reward Hacking），复跑验证结果可复现。",
      },
      {
        name: "ablation-analyst",
        role: "worker",
        workspace: "inherit",
        readOnly: true,
        responsibility: "汇总多轮对比指标、执行消融与误差分析、用科学绘图与 oc-figcheck 输出出版级实验图表。",
      },
    ],
    workflow: [
      "1. @coordinator 与 @eval-guardian 先记录锁定评测脚本、测试集切分与基线分数的 SHA-256 指纹并广播 @all。",
      "2. @exp-engineer 提出单一可证伪假设并实施最小单变量改动，跑完固定随机种子实验后交接 @eval-guardian。",
      "3. @eval-guardian 核查评测文件零篡改、零测试集泄漏并独立复跑核验指标；发现 Reward Hacking 立即判 FAIL 并退回。",
      "4. 有效增益经 @ablation-analyst 补齐消融对比与统计分析，由 @coordinator 汇总可复现实验报告与图表。",
    ],
    guardrails: [
      "严禁修改、放宽或绕过锁定的评测脚本、测试集切分与指标计算公式（零容忍 Reward Hacking）。",
      "每轮实验只允许单变量改动，必须记录随机种子、命令、基线对照与失败实验（禁止只报喜不报忧）。",
      "评测守护员保持只读，未通过完整性与可复现核验的分数不得进入结论。",
    ],
  },
  {
    id: "scientific-deep-audit",
    title: "零硬伤科研深审（四层正交+反例法庭）",
    aliases: [
      "零硬伤深审",
      "物理硬伤审查",
      "scientific-deep-audit",
      "paper-deep-audit",
      "科研深审",
    ],
    category: "research",
    summary:
      "四层正交科研零硬伤审查流水线：净室非零大参数确定性引擎 + 正交物理/公式代码/影响面切片蜂群 + 四大家族强档跨模型盲审红队 + oc-review verify 机器反例法庭与 Chao1 残余风险门禁。",
    channels: [
      { name: "main", topic: "基线 SHA-256 冻结、四层汇合进度、跨家族盲审裁决与科学深审放行结论" },
      { name: "cleanroom", topic: "第一层净室引擎：SymPy/Octave/pint/hypothesis 非零大参数核验与 SSOT 全表对账" },
      { name: "slices", topic: "第二层正交切片蜂群：物理建模/量纲、公式↔代码等价性与补丁影响面调用链取证" },
      { name: "redteam", topic: "第三/四层跨家族盲审红队、oc-review verify 机器反例法庭与 Chao1 残余估算门禁" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        responsibility:
          "冻结稿件/代码/数据基线 SHA-256 并用 `oc-docx extract --latex` 保真分片读稿；统筹四层节奏并在第三层并行调用 `delegate_tasks` 发起四大家族强档跨模型盲审（GPT `gpt-6.3-astra`/`gpt-6.2-sol`、Gemini `antigravity-gemini-4-neon`/`antigravity-gemini-4-carbon`、MiniMax `MiniMax-M4`、DeepSeek `deepseek-v4-flash`；非四大家族与弱档/轻量档在 `--scientific-gate` 中不计入跨家族覆盖，上游 500/429 自动切换同家族强档或其余三大家族强档替补）；第四层运行 `oc-review verify --dir <dir> --script-root <dir>`（默认只采集，经审计或净室脚本显式 `--unsafe-local-exec`，显式 `OC_WITNESS_VERDICT` 协议）与 `oc-review collate --scientific-gate --verification ...`（首轮先 `oc-review ledger init` 或省略 `--ledger`，复核轮次挂载 `--ledger`），仅在 `confirmedP0=0 && unverifiedP0=0 && familyCount>=2 && chao1Residual<0.5`（PASS_READY）时放行。",
      },
      {
        name: "cleanroom-verifier",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility:
          "独立只读运行 SymPy/Octave/pint/hypothesis 非零大参数净室验证引擎（SO(3) 正交与手性、量纲一致、非零大参数往返差分 Fuzzing）及 SSOT 全表数值对账，阻断手抄误差与 RMS/方差混淆。",
      },
      {
        name: "physics-slice-auditor",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility:
          "独立只读负责物理建模、量纲、守恒律、多级旋转链与显式假设边界切片审查；坚持零反例不立项，每条 P0/P1 必须附可独立执行的 `.py`/`.m` 反例脚本（`repro_script`，正常 `exit 0` 并通过 `OC_WITNESS_VERDICT` 协议输出 `confirmed`/`refuted` 裁决）。",
      },
      {
        name: "math-code-parity-auditor",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility:
          "独立只读负责正文公式↔仿真代码逐行等价性与解析雅可比中心差分/复步差分核验切片（公差 <1e-8），专门抓出符号反号、因子遗漏与未同步修改的解析导数。",
      },
      {
        name: "impact-regression-guard",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility:
          "独立只读负责补丁影响面调用链追踪与门控参数穿透检查（逐一核查所有生产调用点是否传入新增 `opt`/物理开关，防静默回退旧模型），根治「修 1 个破 2 个」的次生回归。",
      },
    ],
    workflow: [
      "1. @coordinator 冻结稿件/代码/指标表基线 SHA-256，使用 `oc-docx extract --latex`（大稿按 `--toc`/`--section` 分片）保真提取公式与正文，并先执行 `oc-review ledger init --file <dir>/decision-ledger.json`（或首轮 `collate` 省略 `--ledger`，复核轮次再挂 `--ledger`）后广播 @all。",
      "2. 第一层（#cleanroom）：@cleanroom-verifier 执行 SymPy/Octave/pint/hypothesis 非零大参数净室引擎与 SSOT 全表数值对账，产出遵循 `OC_WITNESS_VERDICT` 协议的反例脚本（`repro_script`）并同步至 #slices。",
      "3. 第二层（#slices）：@physics-slice-auditor、@math-code-parity-auditor、@impact-regression-guard 按零交集物理/代码/影响面边界并行只读深审，严格遵循「零反例不立项」，每条 P0/P1 必附 `.py`/`.m` 反例脚本（正常 `exit 0` 并经 `OC_WITNESS_VERDICT_FILE` 或 stdout `OC_WITNESS_VERDICT: {\"status\":\"confirmed\"|\"refuted\",\"summary\":\"...\"}` 输出裁决）。",
      "4. 第三层（#redteam）：@coordinator 并行调用 `delegate_tasks` 发起四大家族强档跨模型独立盲审（GPT `gpt-6.3-astra`/`gpt-6.2-sol`、Gemini `antigravity-gemini-4-neon`/`antigravity-gemini-4-carbon`、MiniMax `MiniMax-M4`、DeepSeek `deepseek-v4-flash`）；非四大家族与弱档/轻量档在 `--scientific-gate` 中不计入跨家族覆盖与 Chao1 捕获，若任一上游返回 500/429，立即切同家族强档或其余三大家族强档替补，保住跨家族正交覆盖。",
      "5. 第四层（#redteam → #main）：@coordinator 先运行 `oc-review verify --dir <dir> --script-root <dir> --manuscript <file>` 默认安全只采集（绝不直接执行未审计的外部评审脚本；无内核沙箱时 `--exec` 亦自动退回只采集）；仅当脚本由 `@cleanroom-verifier` 自写或经逐行审计无越界读写/外联后，方可显式加 `--unsafe-local-exec` 在当前容器内运行（明确不提供内核级文件系统/网络隔离；要求 `exit 0` + 携带匹配 `finding_digest` 的 `OC_WITNESS_VERDICT`，崩溃/非零退出/截断一律 `unverified` 绝不降级 P0），再执行 `oc-review collate --dir <dir> --script-root <dir> --manuscript <file> --scientific-gate --verification <dir>/verification-report.json [--ledger <dir>/decision-ledger.json]`；仅当 `confirmedP0=0 && unverifiedP0=0 && familyCount>=2 && chao1Residual<0.5`（`PASS_READY`）方可封版放行。",
    ],
    guardrails: [
      "全体审查员与净室验证员严格只读，审计阶段禁止私自改动稿件或业务源码。",
      "零反例不立项与诚实执行边界：所有数学/物理/代码 P0/P1 主张必须附 `.py`/`.m` `repro_script`；外部未审计脚本默认只采集不执行，仅经 `@cleanroom-verifier` 重写或逐行审计后才允许 `--unsafe-local-exec` 按 `OC_WITNESS_VERDICT`（必含匹配 `finding_digest`）协议仲裁；评审 JSON 自填 `verified_by_machine` 仅作展示、绝不能降级 P0，唯有绑定 `findingDigest` + `scriptSha256` + 稿件版本的机器证伪报告方可自动排除误判。",
      "根治修 1 破 2：每轮修订后必须过 `@impact-regression-guard` 调用链与门控穿透检查及非零大参数净室往返回归，杜绝半拉子补丁静默退回旧模型。",
      "严格执行科学深审量化停机门禁：仅四大家族强档（GPT `gpt-6.3-astra`/`gpt-6.2-sol`、Gemini `antigravity-gemini-4-neon`/`antigravity-gemini-4-carbon`、MiniMax `MiniMax-M4`、DeepSeek `deepseek-v4-flash`）计入跨家族覆盖（非四大家族与弱档/轻量档在 `--scientific-gate` 中不计入覆盖），上游 500/429 立即切同家族强档或其余三大家族强档替补，必须经 `oc-review collate --scientific-gate` 达成 `confirmedP0=0 && unverifiedP0=0 && familyCount>=2 && chao1Residual<0.5`（`PASS_READY`）后方可交付。",
    ],
  },
  {
    id: "product-discovery-prd",
    title: "新产品调研与 PRD 策划",
    aliases: ["产品调研", "product-discovery", "prd-discovery", "需求策划", "竞品PRD"],
    category: "product",
    summary:
      "竞品侦察与用户痛点取证、技术与商业可行性评估、产品经理收敛输出结构化 PRD、竞品矩阵与分期路线图。",
    channels: [
      { name: "main", topic: "产品定位、核心假设、最终 PRD 与分期路线图交付" },
      { name: "discovery", topic: "竞品矩阵、用户痛点取证与市场数据溯源" },
      { name: "feasibility", topic: "技术/成本/合规可行性评估与 MVP 边界收敛" },
    ],
    roles: [
      {
        name: "coordinator",
        role: "coordinator",
        workspace: "inherit",
        responsibility:
          "明确目标用户群体、业务边界与核心待验证假设，统筹竞品调研→可行性评估→PRD 撰写节奏并把关最终交付质量。",
      },
      {
        name: "market-scout",
        role: "worker",
        workspace: "inherit",
        readOnly: true,
        responsibility:
          "独立只读开展竞品分析、市场格局与用户痛点取证，所有数据与引用必须标注来源与时间，禁止臆造指标。",
      },
      {
        name: "feasibility-analyst",
        role: "verifier",
        workspace: "inherit",
        readOnly: true,
        responsibility:
          "独立只读评估技术架构、研发工期、商业化与合规风险，标注 MVP 边界、关键依赖与不可行假设。",
      },
      {
        name: "prd-architect",
        role: "worker",
        workspace: "share",
        responsibility:
          "整合竞品证据与可行性边界，输出结构化 PRD 文档（目标/用户场景/功能清单/验收标准/埋点指标/MVP 与分期路线图）。",
      },
    ],
    workflow: [
      "1. @coordinator 划定产品方向、目标用户画像、核心假设与必查竞品清单，广播至 @all。",
      "2. @market-scout 在 #discovery 严格只读完成竞品功能矩阵、定价模式与用户痛点取证（每条数据附来源与时间），直接交接 @feasibility-analyst 与 @prd-architect（引用贴号 #seq，勿 CC @coordinator）。",
      "3. @feasibility-analyst 在 #feasibility 严格只读评估技术可行性、成本边界、合规风险与 MVP 范围切分，标注待证伪假设并交接 @prd-architect。",
      "4. @prd-architect 综合两线证据产出完整 PRD（含竞品矩阵、核心用户旅程、P0/P1/P2 优先级、验收口径与分期路线图），经 @feasibility-analyst 复核约束无遗漏后一次性 @coordinator [done] 收口交付。",
    ],
    guardrails: [
      "竞品与市场数据必须标注来源与时间，禁止臆造用户规模、转化率或竞品定价指标。",
      "@market-scout 与 @feasibility-analyst 保持严格只读，调研与评估期间不得改动项目源码或配置文件。",
      "PRD 必须明确区分 MVP（首期必做）与后续迭代边界，并给出可量化的成功指标与风险降级方案。",
    ],
  },
]);

export function listSwarmPlaybooks(): readonly SwarmPlaybookTemplate[] {
  return SWARM_PLAYBOOK_TEMPLATES;
}

export function getSwarmPlaybook(idOrAlias: string): SwarmPlaybookTemplate | null {
  const key = idOrAlias.trim().toLowerCase();
  if (!key) return null;
  for (const tpl of SWARM_PLAYBOOK_TEMPLATES) {
    if (tpl.id === key || tpl.title.toLowerCase() === key) return tpl;
    if (tpl.aliases.some((a) => a.toLowerCase() === key)) return tpl;
  }
  return null;
}
