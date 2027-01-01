# V5 变更影响与业务验收

变更工具只做离线分析。它不代替原单测、类型检查、发布、审批、设备操作或人工判断，不调模型，不访问生产，不自动改动任何资源。未登记不等于未受影响。

## 工程入口

在独立工作树根运行。除意图预览和 stdin 外，需要有效 Git 元数据及比较基准。容器共享树的 Git 元数据若仅宿主可见，从对应宿主工作树运行。

```sh
npm run impact -- --intent '容器重建后能否续跑'
npm run impact -- --changed
npm run impact -- --base "$BASE" --peer "$OTHER_BRANCH"
node --import tsx scripts/impact/report.mjs --base "$BASE" --json > "$OUT/plan.json"
npm run impact:scope -- --json "$OUT/scope.json"
node --import tsx scripts/impact/replay.mjs > "$OUT/selection.json"
```

- BASE 为此次变更前的共同基准提交。默认取当前分支和 origin/feat/v5-aurora-rewrite 的共同祖先；合入后必须指定原基准，不能用“主干与自己无差异”作证明。OUT 是工作树外的独立目录。实际检查应使用干净的被测合并树；意图、stdin、未提交或变动中的树均不能签发有效结论。
- 开工：先看命中路径、身份字段、已有反例和结果。意图命中只是提示，多个方向共同命中是可能的。执行前对照任务声明和业务入口。默认快速选测附简报，不在常规聊天注入全仓上下文。
- 提交前：对实际差异重算，删除和改名保留旧路径。完整版查新旧两侧的一跳字面导入、已登记测试、相关事故与门禁快照。直接引用支持应用与包的 JS/TS、JSX/TSX、MJS/CJS/MTS/CTS 及包根 index，预筛每个命中行向前至多取三行。字面引用提示不含完整 AST、动态分发和全部别名；大改动、未知与不可用索引要另做域级检查。直接调用快选不能替代 CI。
- PR：V5 change impact 工作流读取同期开放 PR 的文件声明，输出变更摘要和 JSON。在 checkout 前分页取同主干开放 PR；大清单与改名文件补查分页明细，保留改名前后路径。对照两次列表中的头、基准和文件数；取数超时、数量不符、版本漂移不能证明独立，已有的明确冲突仍保留。快照不是事务；未推送工作、快照外的新变化、未报告的历史名和外部制品需另查。支持 --peers 指向同一格式的本地声明：{"complete":false,"peers":[{"name":"parallel","complete":false,"files":["src/example.ts"]}]}。相同文件串行；共享证明只在集成树生成一次；同写或读写交叉联合回放；只读与只读不增锁。该报告只是提示，不能改变原有串行/准入要求。
- 回调后：分别记录主服务、目标运行时、回调送达和原任务业务结果。版本变化必须重算。不要在用户数据上重演故障。没有设备、权限或预算就标明未验。独立 App 的测试、安装与上架不可用服务发版代替。

## 维护边界

[业务契约](../arch/business-flows.json) 是人工维护的跨进程关系。每条登记路径、身份、预期、反例、测试、端侧。路径按完整路径、结尾斜杠目录或末尾星号前缀匹配。业务名保持稳定，reads/writes 表示代码变更可能影响的语义，不是运行时权限。tests 的变更只读；一个写端可以带出直接订阅端，但不会传递地锁住全平台。artifacts 描述多文件共同生成的制品。新场景至少补一个能使旧业务断言失败的对照，更新该表并核实原 CI 发现了用例。禁止把关键词召回当作测试通过。

可选 `readerPaths` 只登记与该链有关的只读消费端，使用精确文件路径（不含通配、目录或测试），不得与同链的 `paths` 重叠。它会带出该链的验证义务并读取相关契约，不因读端变更把它当成写端；其他链与旧版中的写入仍保留。例：积分流水展示读取结算结果但不执行扣款，Codex 回合结束逻辑产出终态但只消费发布代际。

[静态架构](../arch/README.md) 与业务图是两个维度：前者回答语言/依赖/范围，后者回答应证明什么。报告的 assignment 逐路径列出本地未选而由 CI 分配的检查，不能代表该工作流已执行。路径回放直接调用快选实现和通用 CI 分类器（不跑所选任务），报告未知数量、延后的浏览器验证和受保护分组。非脚本语言要在各自工具链验证。不得按相同代码行数或检查数承诺质量。CI 的范围产物在 v5-ops 分片一生成，失败不缩减原检查。

### 变更时不要丢失旧义务

- 完整分析会合并基准和当前版本的直接路径、一跳读端、字面引用命中。旧版存在但不再登记的业务链或目标会进入 `removed`。保留旧业务链不代表旧版证据能证明新版通过。
- `flows[].basis` 区分直接命中（direct，含测试和读端）、写入带出的订阅端（consumer）、导入（import）和意图（intent）。显示优先级不改变验收目标、读写协调或原 CI。快选优先显示直接命中和领域，超过四条请查完整报告。PR 摘要优先展示缺口，并限定每链的参考测试数；**必须下载 impact.json 查完整清单**。
- 领域可用 `sharedEntries` 保留共享入口的领域检查。必须是当前模块能匹配的精确源码路径，不能是目录、通配、测试或其他模块的路径。即使某一功能已精确命中，也保留该领域原有检查作为提示，例如聊天视口挂载岗位直报时仍须关注消息、审批与重连。它不新增写端、不替代验收；单独修改直报组件不会带出整个聊天域。
- 领域的 `references` 是明确登记的说明或清单（精确 .md/.json 路径），不是测试、证据或写端。离线评测按领域独立建议，保留 unknown；删掉旧测试、参考文件或目标也要核实替代关系。

## 目标证据（仅供原任务核验）

用 --manifest 与 --observations 读取外部受信任验证器的脱敏证据。仅接受保存在工作树外的独立记录，不要把 PR 中自报的结果当成受信证据。此命令不提供签名/授权服务，也不替发布系统作决定。

1. 在干净的目标树生成 plan.json，记录 tree 和 acceptance.results 中每个 key 与 proof。proof 绑定树、场景、端、业务断言及反例。人工对照制品来源，不得从“已成功”的记录倒填期望。
2. manifest 为对象：task、environment、tree、notBefore 与 expiresAt（UTC ISO，末尾 Z）及 targets。targets 以 key 为键，内容为 artifact（预期实际制品 SHA-256）、fixture（夹具 SHA-256）、runner（验证器版本）。每个目标独立记录，不得用 Web 证明 Android。
3. 每份原始 JSON 记录必须有 key、proof、receipt、tree、task、environment、artifact、fixture、runner、observedAt、exitCode、executed、skipped、actual、negativeControl。actual 是用户结果断言，negativeControl 是能否抓住故意放回的原错误；未执行不得设置为真。摘要为原始字节的 SHA-256，文件名为该摘要加 .json。索引 observations 是同一目录下由 key、receipt 与 evidenceDigest 组成的数组。跳过记录含 skipped=true 和 reason。仅摘要、无执行、旧版本、重复记录或过期均不能证明通过。每份索引每个目标 key 只能有一条记录；即便重复条目损坏或缺失原件，也不能靠另一条有效记录判通过。不同目标分别验。时间必须为真实 UTC 日期（秒或三位毫秒、Z 结尾），禁止把不存在的日期顺延到下月。
4. 在相同目标树用下列命令读取。该结果只针对列出的场景。未知、跳过或遗漏不能声称整项已验收，严禁回填虚构文件或修改普通测试来凑绿。

```sh
node --import tsx scripts/impact/report.mjs --base "$BASE" --manifest "$OUT/manifest.json" --observations "$OUT/observations.json"
```

涉及 CLI 版本或启动参数时，须在受控候选环境单独做严格初始化。版本从候选清单读取；IMAGE_ID 是已核对本地候选不可变镜像 ID（含 sha256: 前缀），不是活动容器。缺镜像或版本不匹配要失败；普通 PATH 的跳过不是严格验收。

```sh
OC_CODEX_CANDIDATE_VERSION="$(node -p "require('./deploy/v5/runtime-image-pin.json').cliVersions.codex")" \
OC_CODEX_CANDIDATE_IMAGE="$IMAGE_ID" node --import tsx --test packages/gateway/src/__tests__/codexShared.test.ts
```

## 效果观察与退出

使用 npm run impact:score -- "$OUT/holdout.json"。每个独立样本包含唯一 id、原始 files、人工冻结的 required 和 critical 业务链 ID 数组。加入 warmMs、previousWaitMs、waitMs 与 falsePasses 才计入完整样本。样本按时间隔离，不能把制定规则用过的案例作为留出集；关键漏项和未知明列。业务链召回只是代理指标，不等价于逐项验收覆盖。至少 30 例后再看 95% 召回、10% 无关上限、热 P95 2s、等待 P95 增幅 5% 及零关键漏项/假绿。另以连续 30 个新 PR 和同类 14 日补修追踪复核。即使满足也只是可评估，不自动升级为阻断。

最低义务之外的建议不自动算误报。先冻结样本和必要义务，再用独立复核结果制作**新副本**，不得覆盖原始留出集。字段含义：

- `falsePassSamples` 单列有有效假绿计数的样本数，不要求同时具有耗时。计数不全又没有已知假绿时 `falsePasses` 为 null；有已知假绿则如实累计，缺耗时不抹掉事实。仅全量有记录且未发生时才报 0。完整样本门槛不变。
- `extraRatio` 是额外建议占比。每条样本可用 `extraReview` 对已核实的额外业务链分别标记 `relevant` 或 `irrelevant`，不确定则不填。非额外项或旧版失效 ID 一律拒绝。只要存在未判定项，`noise` 为 null；全判定后为无关建议数 / 全部建议数。未归属路径、无必要义务或另列的 `unknown` 数组非空都会阻止可评估结论。原阈值不变。评分仅复现路径与直接订阅，不计算依赖索引、同事分支或执行结果。
- `followUp` 可记录每个 PR 的 `mergedAt`、`checkedAt`（UTC 秒或毫秒，Z 结尾）、`fixes`（同类补修非负整数）及 `evidence`（独立复核依据）。检查时刻不得超前。每条满 14×24 小时且至少 30 条，才将完整无补修的观察记为 observed；缺观察不填零，发现补修即标记 repairs-found。程序不轮询，不验证凭证来源、连续性或人工独立性；须另核连续首父清单、签字及实际证据。review-eligible 仅指评分条件，不替代该观察或业务验收。

治理报告异常时保留原 CI 和域级检查，报告未知，不降低原检查强度。业务回退与检查器回退分开：保留旧媒体版本与回读，运行时未切换时不重放生成，不动历史账务或授权规则。上线前按当前发布规程另行验证。

## 模块建议、责任缺口和快路径

业务链和领域建议是两个不同层次。精确路径仍用 business-flows.json；business-domains.json 只维护模块 ID、用户结果、负控与参考用例。真正的源路径按 modules.json 的同一套 glob、最具体规则和歧义判断解析，非 TS 专轨在 special 中声明。新增模块、同优先级冲突、旧归属消失和不支持的输入分别保留，不把目录有归属算作行为覆盖。目录级测试不是每个文件都要跑的测试；优先检查实际引用、相邻回归及用户可观测结果。

- 快选沿用已选门和同一进程，最多显示 4 条场景；CI 责任取真实分类器并集。缺失时提示，不减少任何门、不跑全量依赖扫描，不改交互会话。
- 完整命令输出 domains.routes、hints、unmatched、retired 和 relatedTests。unknown 仍指未命中精确场景的文件，只有领域建议也不能发放业务通过。测试文件仅提示，不把它当生产写入。意图只在没有命中精确契约时建议领域。
- 原有慢速索引同时输出 routing（direct、domainOnly、excluded、missing、drift）及每个增长键的责任模块。用 `node scripts/impact/debt.mjs BEFORE.json AFTER.json` 对照两份干净树索引；按表和完整键区分新增、加重、减轻、消失和未变，queue 按模块汇总。checkChanges 提示基线、检查器、范围或路由漂移。消失可能是改名、移动或范围变化，需证明原依赖已消除且接口和行为保持后才能销账。绝不从该报告自动改写基线。
- 验证：`node --test scripts/__tests__/impact.test.mjs`；架构全量复核在快车道外使用 `npm run impact:inventory --silent`。不要混淆短路径用时、整套测试耗时和线上产品响应时间。

### 浏览器夹具与单测归属

业务域表的可选 `fixtures` 只接受 `packages/web-react/browser-tests/` 内精确的 TSX 测试夹具路径。改夹具时提示对应域的真实测试，不把夹具当成可执行用例、业务写入或通过凭证。未登记的夹具仍显示未匹配；禁止整目录通配。新增或迁移测试时一并核对域归属与真实执行入口。
