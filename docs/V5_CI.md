# V5 CI 回归自动化(Aurora v5 CI)

Workflow:`.github/workflows/v5-ci.yml`
触发:push / PR 到 **feat/v5-aurora-rewrite**,以及手动 `workflow_dispatch`。
调度分两梯队、`fail-fast: false`(一个套件失败不取消其余,永远看全量结果)。
第一梯队是产生 7 个 required check 的任务（`lint` / `typecheck` / `gateway` / `storage` /
`web-react` / `commercial-unit (known-failures diff gate)` / `v5-ops`），全量时已有 20 个测试作业。
路径判定后，只有只读的 `integ-budget` 与它们一起争取执行名额。`tested-tree` 和
`ci-queue-sentinel` 在预算作业结束或跳过后入队，不要求预算成功。调度闸从预算作业
开始计算 20 秒的先行时间，计入预算检查和调度闸自身的排队时间；预算未通过、跳过或
时钟数据异常时仍等满 20 秒。第二梯队（`protocol`、`client-core`、`channels`、
`web-react-browser`、`node-agent-go`、`commercial-integ`）在调度闸结束后入队。
真正的集成分片仍须等调度闸和预算检查均通过。预算检查和集成分片
使用相同的路径条件：只有明确不受影响才裁剪，路径判定失败或输出缺失时仍运行。
调度不替代测试，仍由各 job 的 `if` 判定是否执行。互相独立的 npm 和系统依赖并行安装，
包括浏览器的中文字体和集成 pr-2、pr-9 的独立 Redis；任一失败即阻断后续测试。Gateway 在仅复制源码和历史的临时目录安装一次依赖，再用 UID/GID 1000 测试。
浏览器三片使用 `install-cjk-fonts.sh`：索引刷新限 60 秒，主源预下载限 45 秒；若失败，只切换一次到保留签名要求的 Ubuntu 官方源，预下载限 90 秒。实际安装只用已下载的指定版本，核对包状态、版本和中文字体匹配，不重试安装或浏览器测试。缺失任何一片的回执，汇总仍失败。
Gateway 用 5 台独立 runner，按历史耗时从长到短分配给当前预计负载最小的一片，片内串行。
commercial-unit 用 4 台独立 runner，各片文件数差不超过 1。按长测试耗时从大到小分配，
短测试和新文件尽量保留原 C 序轮转位置。权重只影响调度，不决定用例是否入选。
每组需要运行时仅在全部分片成功后汇总为原 required 名（已命中同树复用除外）。本地不设分片变量仍全跑。
同一 PR / ref 的新 push 会取消上一轮(concurrency cancel-in-progress)。

### 调度与个人版复用（OCV5-1493 / OCV5-1556）

当过滤器明确判定 Web 不受影响、只需跨包事故门时，Web 仅派发第一片；缺少范围证据时仍派发五片。所有第二梯队任务明确不需要时不再派发计时器。PR 预算作业相对路径判定结束排队 60–3600 秒时，集成分片并发上限降至 4，七片仍全部执行；其他情况为 7。

正式个人版 worker 的快速与完整通道可尝试复用精确代码树的 Web 类型检查。候选还须匹配 Node、npm、锁文件与编译器指纹，并通过同次运行和完整覆盖核验。调度消息或任意单个绿色作业不是证明。查询限时 15 秒，未命中转本地，记录未命中阶段；不取代 Vite 构建及产物检查。

前端产物未命中时，独立的 Vite 构建与证据查询重叠。仅当本次 PR 各实检通过、仅剩归类作业时，可在 Vite 成功后再独立核验一次完整证据；仍未完成或核验失败时必须本地执行类型检查，Vite 不重复启动。

如果首次查询发现受保护主干上唯一、同 SHA 的首轮 push 仍在运行，本机类型检查照常立即开始。只有本机编译持续 120 秒且没有输出时，才对原 push 独立复核一次（15 秒限时）；不轮询、不接受 PR 裁剪结果。仅同一运行的完整证据通过，才允许用进程句柄结束本次重复编译并丢弃其暂存增量文件。已出现的编译错误、退出异常或 Vite 错误仍按失败处理。命中时发布摘要标记 `frontendProof=late-full-push`，`frontendTscSec` 记录本机实际占用时长。

合并后的 push 不把 PR 原始分支当作唯一被测树。唯一同仓已合入的 squash PR 可由合并预览证明：校验 GitHub 上预览提交的父顺序（当前基线、PR 头）、目标树、全量覆盖及唯一首轮作业。若七个保护检查均成功、没有已知失败而非必需作业尚在收尾，changes 只输出已核实的 PR 号和运行号。push 的 same-tree 用 GitHub 并发组排在该 PR 后面，不取消原运行、不占用 runner 睡眠、不阻塞发车。取得执行权后重新独立验证同一运行全绿和全部证据；变更、缺证、重跑或失败均执行 push 全量检查。无排队提示时原同树及多轮继承规则不变。

上班失败的动态导入源文件未变时，先做本班真实宿主打包复验再启动前端，成功不再重复打包。调度提示失效时照常并行。明确打包失败时仅向可证明属于本班的前端进程请求退出，仍须排空；前端复用依赖在来源与暂存目录分别核查。

与 v3 CI(`fix/v3-test-gate` 分支的 `.github/workflows/ci.yml`)同源:依赖安装
(`actions/setup-node@v4` node 20 + `cache: npm` + `npm ci`)与 PG/Redis service
containers 使用同一套测试端口与凭证，探活及临时存储策略见下文。

`protocol` 与 `client-core` 使用根锁文件和 `--include-workspace-root` 安装根测试工具，
前者选择 `packages/protocol` 和 `packages/kernel`，后者选择 `packages/client-core`
（随依赖安装 protocol）。两者的 setup-node 下载缓存键包含根锁和这四份 package.json，
与全仓 npm 缓存分开；不传递 node_modules、编译输出或通过凭证。测试命令不变。
channels 需真实网关，storage 还运行 MCP 测试，均保持全仓安装。

## Job 一览与本地等价命令

| Job | CI 命令 | 证明的用户可见事实 | timeout |
| --- | --- | --- | --- |
| tested-tree | `git rev-parse HEAD^{tree}` + coverage(`full`/`filtered`) → 产物 `ci-tested-tree`(仅 pull_request) | 记下本次 PR 运行真正测的 tree(refs/pull/N/merge)与是否全量执行(coverage),供合并后 push 的 same-tree 逐字节比对;裁剪 PR 记 `filtered` 不允许被 push 复用 | 3 min |
| same-tree | `bash .github/scripts/ci-same-tree-evidence.sh <sha>`(仅 push) | 合并后 push 去重:仅当 push commit 的 tree 已被某次全绿且 `coverage=full` 的 pull_request 运行原样测过 → 其余 job 跳过;裁剪 PR/tree 不同/产物缺失或查询失败 → 全量跑;deploy 绿门不把 skipped 当绿。PR 上为 skipped | 3 min |
| changes | `bash .github/scripts/ci-commercial-paths-filter.sh` | 纯 `git diff` fail-closed 白名单路径过滤(`push`/`workflow_dispatch`/共享根文件/未知路径/异常一律输出全量 `true`):仅当 `changes.result == 'success'` 且对应输出显式为 `'false'` 时裁剪;非 required 重型 job 与整组无任务的 gateway/web 分片在 job 级跳过；storage 保留 step 级跳过。原名 required 汇总照跑，web 额外核对跨包事故门,绝不因 `changes` 失败或缺失输出导致 required check 跳过 | 5 min |
| ci-queue-sentinel | `(none; scheduling gate)` | 秒级调度闸:先让第一梯队(含 required 7 job)抢 runner,再放行 integ/browser | 2 min |
| typecheck | `npm run typecheck && npm run check:ci-parity` | 全仓类型闭合（含前端 noEmit，一次供两门使用）；独立 build:web-react 仍检查类型再打包，CI 与 check:v5 的 bundle 仍执行同一 Vite 构建及预算门。CI 门集合 ≡ `check:v5` 门集合(见下「CI parity 门」) | 20 min |
| lint | `npm run lint:scheduler-wiring && npm run lint:agent-containers-sql && npm run check:test-retries && npm run check:governance:fast && npm run check:route-sync && npm run check:rest-contract && npm run check:ui-gates && npm run check:action-parity && npm run check:architecture:zero` | 导出的调度器/轮询器真的被 start(HealthPoller 事故);读 `agent_containers` 显式带 state,vanished 行不渗进用户视图/计费聚合;禁止静默 test retry;核心安全快门(`check:governance:fast`)、多租户路由同步(`check:route-sync`)、核心 REST 契约(`check:rest-contract`)与 UI 硬门(`check:ui-gates`)、动作清单与架构零违规 | 10 min |
| protocol | `npm run test:protocol && npm run test:kernel` | gateway↔web-react↔容器的帧与错误码单一权威(frames / turnErrorTaxonomy / promptQueueFrames / modelAuthority)未漂;kernel 脱敏/日志/trace 契约 | 10 min |
| client-core | `npm run test:client-core` | Web/Desktop/Mobile 三端共享零 DOM 客户端核心（含 `typedRestClient`）契约 | 10 min |
| channels | `npm run test:channels` | 企微 iLink 收发/媒体/配对链路契约 | 10 min |
| gateway | 检查 `gateway-parts` 矩阵结果 | 保留原必需检查；仅路径判定成功且 gateway=false 才要求矩阵 skipped，否则必须 success | 2 min |
| gateway-parts | `npm run build:gateway-test-artifacts && npm run test:gateway && npm run test:cli` | 锁定依赖构建真实 CCB/MCP 工具宿主后验证网关会话/工具/路由与 CLI。GATEWAY_UNIT_SHARD=K/5 按实测耗时由长到短分给预计最早完成的片，CLI 仍只在第五片。文件由 find 全量发现，gateway-unit-weights.json 只影响分配，新文件按短任务均值调度 | 25 min |
| storage | `npm run test:storage && npm run test:mcp-memory` | 持久化层与记忆子系统 | 15 min |
| web-react | 汇总 `web-react-parts` | 仅路径判定成功且 web_react、incidents 均为 false 才要求矩阵 skipped，否则必须 success；构建时另核 typecheck 成功后签出的本次 run ID + SHA | 2 min |
| web-react-parts | `npm run check:v5:incidents && npm run check:v5:e2e-selectors && npm run check:tutorials` 与 `npm run bundle:web-react` 并行；另四片各跑 `npm run test:web-react -- --shard=K/4` | 历史事故、教程只追加、选择器、正式构建和 jsdom 全量单测；仅跨包事故门受影响时由第一片执行 | 30 min |
| web-react-browser | `npm run test:browser -- --part K/3` | 三个独立 PG/Redis runner，保留真 Chromium、中文字体和原四段测试；按历史耗时分配主段文件 | 20 min |
| web-react-browser-result | 汇总 `web-react-browser` 三片 | 保留原检查名；调度、矩阵均成功且三片均交回本 SHA 的对应凭证才通过 | 2 min |
| node-agent-go | `npm run build:node-agent && npm run test:node-agent` | node-agent(Go)编译 + vet + `-race` 单测闭合:容器资源限额/运维参数改动不能带着编译错误或竞态合入(2026-08 FormatFloat 事故) | 10 min |
| v5-ops | 汇总 `v5-ops-parts` | 仅矩阵成功且收到三份与本次 GITHUB_SHA 及片号匹配的成功标记才通过，缺片、取消或失败均不通过 | 2 min |
| v5-ops-parts | `npm run test:v5:ops`（本地默认全量，CI 传 `V5_OPS_SHARD=1/3`、`2/3` 或 `3/3`，独立 PG 和 root runner） | 发布/回滚脚本的安全契约(真 psql 持久化);迁移编号门规则 + **对真实仓库状态的断言**(不重号、缺口必须声明 `-- order-dependency:`、新迁移登记进 `requiredMigrations`,规则同 `npm run lint:migration-order`) | 20 min |
| commercial-unit-result | 检查 `commercial-unit` 矩阵结果 | 保留原 commercial-unit (known-failures diff gate) 检查名 | 2 min |
| commercial-unit | `npm run test:commercial:unit:gate` | 四片各自使用 PG、Redis 和零基线 diff 门，COMMERCIAL_UNIT_SHARD=K/4 | 30 min |
| integ-budget | `node --experimental-strip-types .github/scripts/integ-shard-budget.ts check-workflow` | 分片 job 上限等于清单 max-minutes；file/mutex 超时不在 workflow 里再写一套 | 10 min |
| commercial-integ | `npm run test:ccb:box-context`(CCB 无损上下文/媒体保留/转录完整性,bun) + `bash .github/scripts/commercial-integ-gate.sh <shard>` | 真 PG 语义:能注册/能收验证信/能登录/refresh 家族被盗整族吊销/下单加积分/同一 request_id 只扣一次钱/会话 tape 落库读回/新表有保留策略 | 见各片 max-minutes |
| ci-classify | observe-only `node .github/scripts/ci-classify.mjs` | 本 attempt 的 passed / infra-error / failed 分类 + 失败签名；仅作业列表完整且其余作业均成功或跳过时省去失败材料下载，分类和上传始终保留；不改变发布判定 | 10 min |

一把梭:`npm run check:v5`。**它与 CI 的 job 命令并集必须逐条相等**,由 `npm run
check:ci-parity`(挂在 typecheck job 里)机器核对 —— 任一方向差集非空即红。
历史教训:2026-07-26 审计发现 `check:v5` 缺 `test:browser`、CI 缺 `test:mcp-memory`,
开发者按文档跑绿却漏掉最贵的那道门。


本地预检快车道:`npm run check:v5:fast`(`scripts/select-gates.ts` + `scripts/run-v5-fast.ts`)。它按 `git diff origin/feat/v5-aurora-rewrite...HEAD` ∪ 工作区裁剪要跑的门,并把独立门并行执行;带 `test-mutex.sh commercial` 锁的 两门(unit / integ)彼此串行,避免再制造锁竞争。**它不是 CI 的替代,也不进入 `check:v5` 链** —— parity 门只核对全量集合。T2 / nightly / 合并前仍跑 `npm run check:v5`。

注意:`check:v5` 是 v5 的质量门,**不含** biome lint(`npm run lint`,当前 3657 error
存量,见「已知风险」)与 `lint:undefined-refs`(仅用于遗留 vanilla 模块检查);v3 / 个人版的全量门仍是 `npm run check`。

integ 分两档:**PR 门第一梯队**(文件数见 `npm run lint:integ-tiers`,7 个分片 `pr-1`…`pr-5`、`pr-8`、`pr-9`,原 `pr-6`/`pr-7` 已随 R31 废弃校准壳退役)已在 `check:v5` 与 CI 里;
**夜跑梯队**(5 个分片 `nightly-1`…`nightly-5`)走 `.github/workflows/v5-integ-nightly.yml`,失败开工单而非阻塞 PR。
梯队清单由 `npm run lint:integ-tiers` 强制:新增 `*.integ.test.ts` 不登记进任一梯队即红
(近 30 天新增了 59 个 integ 文件,没有这条门一年后又会攒出一堆谁也不跑的用例)。

前端静态资源与遗留包说明(OCV5-928 起生效):v5 master 注入 `OC_RUNTIME_CHANNEL=v5` →
web root = `packages/web-react/dist`(`spa` 模式);v5 用户容器默认以 headless 模式运行、
不挂载静态 web root;非 v5 默认模式也不再回退到已卸载的遗留 vanilla 前端包(如需本地静态托管,
可显式传入 `--web-dir` 或 `OC_WEB_DIR`,见 `packages/cli/src/commands/gateway.ts`)。遗留
vanilla 前端包及其 `test:web` 脚本已在 V5 仓库彻底移除。

### CI parity 门(`scripts/check-ci-parity.ts`)

它做三件事:
1. 解析 `.github/workflows/v5-ci.yml`,展开 matrix,收集所有 job `run:` 里的
   `npm run <script>`;
2. 与 `package.json` 的 `check:v5` 链里的 `npm run <script>` 集合**双向比对**;
3. 核对本文件上面那张 job 表格的首列 ≡ workflow 里真实的 job 名。

硬要求:**CI 里禁止写 `npm run --workspace <ws> <script>`** —— 脚本名不在固定位置、
无法与根脚本集合对齐。要跑 workspace 脚本就在根 `package.json` 加 alias(例:
`test:browser`),两侧都用 alias。违反时 parity 门直接红并给出改法。

`npm run test:browser` 默认仍执行 web-react 工作区的完整命令。分片只读取该命令：
第一片执行前置冒烟，第三片执行 session-display 和末段测试，三片各自以原 4 并发执行
主段的一个不重叠子集。`.github/scripts/browser-weights.json` 的毫秒数只用于调度，
新文件无样本按 25 秒估算，不能决定是否执行。调整命令结构时必须同步更新解析及等价性测试。
比较优化前后以完整 Actions 首跑（含排队和汇总）为准，另列 runner 分钟，不能将估算当作实测。

### 快门 vs 慢速治理巡检（OCV5-1185）

- **PR / push 阻断快门（`.github/workflows/v5-ci.yml` `lint` job + `check:v5`）**：运行 `npm run check:governance:fast`（核心安全与结构守卫）、`npm run check:route-sync`、`npm run check:rest-contract` 与 `npm run check:ui-gates`。
- **架构零违规（必过 `lint`，不按 PR 路径裁剪）**：本地运行 `npm run check:architecture:zero`。复用 `check-architecture.ts` 全量扫描生产源码；普通违规（含未映射文件）、子域越界和文件循环依赖都必须为零。三份架构基线必须有效且 `entries` 为空，缺文件、解析失败或空扫均阻断。修复实际依赖，不要重写基线；单独运行旧的 `--enforce` 增量检查不等价。
- **每日慢速治理巡检（`.github/workflows/v5-governance-slow.yml`）**：每日 `20:00 UTC` 及 `workflow_dispatch` 运行全量历史棘轮与治理套件（`npm run check:governance:fast -- --legacy-all`）及死代码周检（`scripts/check-dead-code-weekly.ts`），并上传 JSON 回执产物 `v5-governance-slow-receipt`。

### OCV5-1263：队列和长作业的验收口径

- 路径判定仍取得完整提交历史，只在工作区检出过滤脚本目录。保留三点差异、合并预览双亲、缺证据全跑和 20 秒首批保留窗；矩阵声明顺序只是调度偏好，不假设 GitHub 保证派发顺序。
- 将串行的 `host-chat-pressure.test.sh` 整文件从第一组移到第二组开头，仍用 Bash 执行一次。第二组出具回执前逐行核对该脚本声明的 PASS 标记，少一项、重复、乱序或命令失败均不通过。真实 TTL、回退和 PG 用例、三组的完整历史与 root 身份不变。并行测试的套件时长不能直接当作迁片节省的墙钟。
- 发布工具三组按 `npm run test:v5:ops` 默认顺序串接。第三组的 TS 主批、验证配置和回执检查通过后，在原 runner 内并行执行两路独立夹具：本地构建缓存一路，出口恢复、聊天入口和验证范围另一路。各路内部仍按顺序执行，失败即停；两路都结束且都成功才算通过。汇总以当前 SHA 及片号验三张回执，不能拿另外一片的回执补缺。
- 集成片仍全量按锁安装。需额外安装 Redis 的 pr-2 和 pr-9 优先使用 npm 下载缓存，缺包时联网；其余五片仍用原命令。保留独立 PG、Redis、Bun 和全部环境证明。并行安装输出每个子命令自己的耗时，不把等待较慢一方的时间误算给另一方。
- 比较从创建到完整首跑终态的墙钟，同时检查全部执行作业秒数、首跑成功率和各片最长时间。增加分片后若总量或排队恶化，不以局部提速宣告达标。


## commercial-unit:分片耗时与覆盖

`commercial-unit-gate.sh` 的文件发现仍是唯一清单。`K/4` 使用 `commercial-unit-plan.mjs`；
其它分母仍按 C 序轮转，不设分片则跑全量。计划器出错、空片、重复输入均阻断。
校准 `commercial-unit-weights.json` 时，按文件只加总顶层 TAP 耗时，避免重复计算嵌套测试。
OCV5-1439 使用 #1949–1955 的 11 轮、44 份 TAP；跨轮中位数至少 3 秒的文件记入 `fileMs`。
每片用实际测试步骤耗时减去当轮长测试耗时，取跨轮中位数，再扣除四片中的最小值，
作为 `residualMs`，估计启动、短测试和并行重叠造成的差异。更新前用留一回放核对最慢片。
OCV5-1570 复校使用 12 次运行的 48 份 TAP（截至 #2128 的主干检查）：仅采用可唯一归属的顶层耗时，
分片残差只采纳其中与当前文件分配一致的 8 次。跨轮长测试中位数用于调度，不能替代真实检查。

## commercial-unit:并行准备依赖

每片在临时 Ubuntu runner 检出代码前启动系统包安装，与 checkout 和 Node 缓存恢复并行。
安装进程先持有本片临时目录中的文件锁；后续安装步骤一边运行 `npm ci`，一边等锁释放、
打印系统包日志并核对成功状态。任一路失败、状态缺失或截断都阻止测试启动。
随后仍逐项检查工具版本、Python 模块、字体、系统包清单和 PG/Redis 就绪状态。
若下载超过 45 秒，只在临时目录内尝试签名验证的 Ubuntu 官方源，失败回到原源。超时只限预下载，实际安装不重试、不吞错。

## commercial-unit:挂死看门狗(分钟级止损)

2026-09-06 PR #557 两轮:一条用例 `await` 容器帧永挂 → TAP 零增长 → job 吃满 30 min 被
GitHub cancel,且 cancel 后没有任何栈可查(INC-20260906-COMMERCIAL-UNIT-HANG-DEFAULT-CODEX-MODEL)。
现在 `.github/scripts/commercial-unit-gate.sh` 在后台跑 runner,每 10s 看 TAP 字节数:

- 连续 `COMMERCIAL_UNIT_IDLE_TIMEOUT`(CI 240s;基线单套件最长 ~36s、叶用例最长 ~9s)零增长
  → 对 runner 派生的全部 node 进程发 SIGUSR2(`NODE_OPTIONS=--report-on-signal`),把每份
  diagnostic report 的 JS 栈 + 活跃 libuv 句柄摘要以 `# hang-watchdog:` TAP 注释追加到 TAP 尾,
  再整树 TERM→KILL,runner 退出码统一 124。
- TAP 因此缺 plan/汇总 → diff 门判据 A/G 照样红;`# hang-watchdog:` 是注释,不参与判据。
- `OC_TEST_MUTEX_TIMEOUT` 在 CI 透传为 1500s(默认 3600 > job 的 1800,等于没有)兜总预算。
- 原始 report 含环境变量,只留在 0700 私有目录,不进 artifact;TAP 里只有栈与句柄摘要。
- 本地复现:`COMMERCIAL_UNIT_IDLE_TIMEOUT=30 TAP_OUT=/tmp/x.tap npm run test:commercial:unit:gate`,
  被杀的用例 = TAP 尾最后一个没有 `ok/not ok` 收尾的 `# Subtest:`。

## commercial-unit:基线失败集 diff 门

商业 unit 套件(`test:commercial:unit`)早期曾存在存量失败，现经清债已将
`.github/known-failures/commercial-unit.txt` 与 `.counts` **全部归零**（`fail_max = 0`）。
为保留对截断/静默 skip/新增回归与临时豁免准入的严格防线，commercial-unit job 继续走基线 diff 门:

1. `.github/scripts/commercial-unit-gate.sh` 跑套件并生成 TAP。为避免多 worktree /
   多 agent 并发互相截断,本地默认写到当前 worktree 的 Git 目录;可用
   `TAP_OUT=/path/xx.tap` 显式重定向。CI job 通过唯一变量
   `COMMERCIAL_UNIT_TAP=commercial-unit-<片号>.tap` 把 `TAP_OUT` 和 artifact 上传路径绑在
   一起;无论测试成败都上传名为 `commercial-unit-tap-<片号>` 的产物,产物缺失本身也会让
   job 失败,避免门禁只报套件名却丢失真实断言详情;
2. `.github/scripts/diff-known-failures.sh` 判定,判据见下。

### diff 门的七条判据(2026-07-26 重写)

重写前它只做"顶层失败名 diff"一件事,实测有三个洞(主干全绿 run 30190800591 的
commercial-unit TAP artifact:`1..1067` / `# tests 4696 / # pass 4590 / # fail 61 /
# cancelled 39 / # skipped 0 / # todo 6`,顶层 `not ok` 19 条、嵌套 `not ok` 103 条):

- 判据只覆盖 19 个顶层名 → 61 个真实失败 + 39 个 cancelledByParent 全部不入判据;
- 跑了一半也算绿(OOM / test-mutex 看门狗 kill rc=124 / 中途崩溃);
- infra-failure 分支要求"actual 为空",而基线保证 actual 恒非空 → 实际走不到。

现在的判据(任一不满足即红):

| 判据 | 内容 | 它让"门绿"多证明什么 |
| --- | --- | --- |
| A | 必须有顶层 plan 行 `1..N` 且 `N` == 实际顶层测试点数;`# tests / # pass / # fail / # cancelled / # skipped` 汇总行齐全 | 这一轮**跑完了**,不是跑了 60% 被 kill |
| B | `# skipped` 必须为 0 | fixture 真起来了(没起来时整套会静默 skip,node 还退 0) |
| C | `# fail` / `# cancelled` 不超过 `commercial-unit.counts` 的上界 | 已登记套件**内部**没有多出失败;灵敏度从 19 提到 4696 |
| D | 顶层新增失败(不在基线里)→ 红 | 没有新的整套件回归 |
| E | `core-contract-suites.txt` 里的套件名一旦进基线 → 红 | 那几条用户当场可见的事实**永远没有豁免通道** |
| F | stale 条目(基线里本轮没失败的)→ CI 里红 | 基线单调递减,不给未来的真回归预留豁免 |
| G | runner 非零退出时,只有 A–F 全过才放行;若 TAP 显示零失败零取消却非零退出 → 红 | 非零退出不会被"没有新失败"顺手洗白 |

严格档:`CI=true` 时默认开(判据 **B、C、F** 是红)。本地默认宽松档(这三条降为
warning),因为它们都依赖"判绿环境 = CI"这个前提:CI 以 root + PG + Redis 跑,
commercial unit 里 16 个文件的 `{ skip: !IS_ROOT … }` 环境门在那里全部命中真跑
(实测 `# skipped 0`),而开发机非 root 必然 skip 几条;基线失败集同样按 CI 的
docker mock 行为校准。本地想跑严格档:`KNOWN_FAILURES_STRICT=1`。
A / D / E / G 两档下都是硬红 —— 截断就是截断,新失败就是新失败,禁豁免就是禁豁免。

门自身的红绿对照锁在 `scripts/__tests__/knownFailuresGate.test.ts`(随 `test:v5:ops`
在 CI 跑):每条判据都有"该拦的输入确实 exit 1"和"修好后 exit 0"两侧用例。

### 配套的两个基线文件

- `.github/known-failures/commercial-unit.counts` —— `fail_max` / `cancelled_max`
  两个上界。**超过 → 红;低于 → warning 提示收紧,看到就把数字改小。**
  文件里有变更记录,抬高上界必须写理由。
- `.github/known-failures/core-contract-suites.txt` —— 禁豁免清单,以及"新增条目
  的判据"(用户当场可见 + 无声失效 + 有事故前科/单一权威语义,三条全中才加)。

这两个文件缺失时门直接红 —— 删文件不等于跳过判据。

防静默 skip:商业测试的 DB 门控是 `process.env.CI === "true" ||
process.env.REQUIRE_TEST_DB === "1"` —— 命中门控时 PG 不可用会直接 throw
"Postgres test fixture required" 而不是 skip。gate 脚本无条件
`export REQUIRE_TEST_DB=1`,CI job 又设 `CI=true` + 起 PG/Redis services,
双保险:DB 门控测试要么真跑,要么显式红,绝不静默绿。

CI 的 commercial-unit 命令通过 `sudo env ...` 以 root 执行。这不是放宽测试:
v5 master 的 systemd unit 明确是 `User=root`,而 container provision 的真实权限契约
会创建 `/run/ccb-ssh/u<uid>` 并 `chown root:1000`。GitHub 托管 runner 的普通用户既
不能在 `/run` 建目录也不能 chown,会让所有触发 provision 的单测稳定报 `EACCES`,
形成“本机(root)绿、CI(runner)红”的假回归。root 运行同时让标记为 requires-root 的
artifact/seed 校验在 CI 真正执行;runner 是 GitHub 一次性虚机,不接触生产主机。


### known-failures 条目准入（OCV5-119）

每一条非注释条目的**上一行**必须是：

```
# issue=OCV5-<n> approved-by=<who> expires=YYYY-MM-DD
```

- `expires` 已过 → 红（到期必须删行或续期，禁止无限豁免）。
- 条目所属套件 ∈ `.github/known-failures/core-contract-suites.txt` → 红（核心旅程/计费永远不能进清单）。
- 机器门：`node .github/scripts/check-known-failures-policy.mjs`（挂在 `commercial-unit` job 现有 diff 门之后）。
- 当前清单已归零；新增条目仍走本规则，**不放宽**。

### 静默测试重试禁令（OCV5-119）

`npm run check:test-retries` 扫 `vitest.config*` / `playwright.config*` / `*.test.{ts,tsx,mjs}` / `e2e/**`：
`retry:` / `retries:` 为 1–9、`test.retry(`、`.retry(`、`OC_E2E_RETRIES` 默认值 ≠ 0 → 红。
唯一放行：同一行或上一行 `// oc-retry: transport <原因>`。
`OC_TEST_RETRY_ENFORCE=0` 时只 warning（观察档）；CI 默认 enforce=1。

### flake 账本（OCV5-119，只观察）

`scripts/v5-ci-flake-ledger.sh record <sha>` 在 deploy CI 绿门通过后非致命调用。
attempt 1 为 failed/infra-error 且末 attempt passed → 记 candidate JSONL。
`report --days N` 永远 exit 0。第一期**不阻断发布**。

### known-failures 清单维护

文件:`.github/known-failures/commercial-unit.txt`
格式:每行一个顶层 test/suite 名(与 TAP `not ok N - ` 后的文本一字不差,
含 TAP 转义如 `\#`);空行与 `#` 开头整行是注释。

- **修掉一个存量失败 → 从清单删掉对应行**,这是**硬要求**:stale 条目在 CI 里
  直接判红(判据 F),不再只是 warning。目标是清单单调递减、最终删空。
- **新增失败原则上禁止入清单**(那是回归,修代码去)。唯一例外:环境变化
  暴露出的、可证明与本次改动无关的历史失败,加行时必须在 PR 里说明依据。
  `core-contract-suites.txt` 里的套件**连这个例外都没有**,只能修。
- 重新生成 / 核对清单(在仓库根目录,需本地 PG fixture):

  ```bash
  CI=true REQUIRE_TEST_DB=1 \
  TEST_DATABASE_URL=postgres://test:test@127.0.0.1:55432/openclaude_test \
  npm run test:commercial:unit > commercial-unit.tap 2>&1
  grep '^not ok' commercial-unit.tap | sed 's/^not ok [0-9]* - //' | sort -u
  ```

  清单最初由该命令于 2026-07-05(HEAD=151f7b41)本机两次实跑取并集生成
  (30 条稳定 + 1 条负载敏感 flaky)。经多轮清债，当前 `commercial-unit.txt` 与
  `commercial-integ-pr-1/2/3.txt` 存量条目**已全部归零**（`fail_max = 0`），
  stale 检查在 CI 中保持硬红以防清单回涨。

- 已知局限 ①(粒度):基线粒度是**顶层 suite/test**。若一个 suite 已在基线内,
  其内部新增的子测试失败不会被名字 diff 捕获。**这一条现在由判据 C 的
  `fail_max` / `cancelled_max` 计数上界兜住** —— 名字看不见,数字看得见。
  清单越短门越灵敏的结论不变。

- 已知局限 ②(键的唯一性,**登记为债**):基线键是裸的顶层套件名,不含文件路径。
  当前 19 条零重名纯属运气,不是机制:两个不同文件里出现同名 `describe` 时,
  一条基线行会同时豁免两处。
  触发条件:出现同名顶层套件(可用
  `grep -rhoP '^describe\("\K[^"]+' packages/commercial/src --include='*.test.ts' | sort | uniq -d`
  查)。届时把键升级为 `<相对路径>::<套件名>`;代价是 node:test 的 TAP 顶层行不带
  文件名,需要改成按文件分组跑或改用 `--test-reporter` 自定义输出,不是一行改动,
  所以本轮先登记不做。

### 本地 PG/Redis fixture

与 `v5-ci.yml` 测试端点一致的一次性 fixture（Docker）：只在回环地址发布，避免与 runner 其他网卡上同号的临时端口冲突。若回环端点本身被占用，初始化必须失败，不复用未知实例，也不放宽测试库身份校验。

```bash
docker run -d --name oc-test-pg -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test \
  -e POSTGRES_DB=openclaude_test -p 127.0.0.1:55432:5432 postgres:16
docker run -d --name oc-test-redis -p 127.0.0.1:56379:6379 redis:7
```

浏览器和集成任务的 PG/Redis 每 2 秒探活一次，最多 60 次，单次超时 5 秒。
PG 探测容器内 127.0.0.1，避免将初始化阶段只监听 Unix socket 的临时进程误判为就绪。
原有服务等待步骤及任务总超时保留。

只有 `commercial-integ` 的一次性 PostgreSQL 16 在上例 `postgres:16` 前另加
`--tmpfs /var/lib/postgresql/data:rw,size=2g`。每片独立，从空库重放迁移，不复用上次状态。
测试前从服务器读取实际数据目录，核对文件系统和 `fsync`、`synchronous_commit`、
`full_page_writes` 均符合预期，否则失败。容器停止即丢弃数据；这不是掉电恢复证明。
不得用于需要跨容器重启保留数据的测试或线上数据库。其他任务保持原存储。

unit 套件只用到 PG(`TEST_REDIS_URL` 仅 integ 测试使用);测试代码内置默认
`postgres://test:test@127.0.0.1:55432/openclaude_test`,端口对上即可零配置。

## commercial-integ:分层 + 四条判绿判据

### 为什么单独一层

`packages/commercial` 的单测把"SQL 真行为"**显式 delegate 给 integ**
(`turnDispatchStore.test.ts` / `turnDispatchReconciler.test.ts` /
`preferences.test.ts` 的头注释白纸黑字写着"由 integ 覆盖")。而 2026-07-26 门禁
审计实测:这 110 个 `*.integ.test.ts` / 1549 个用例在 CI、deploy、playbook 三处
**都不跑** —— 委派链的下游根本不存在,近 30 天还新增了 59 个文件进这个黑洞。
本节记录把它接成真门的方案。

### 分层与分片

单一权威 = `.github/integ-tiers/*.txt`(格式与登记规则见该目录 README):

| 梯队 | 在哪跑 | 判定 |
| --- | --- | --- |
| `pr-1` … `pr-5`、`pr-8`、`pr-9`（7 片） | `v5-ci.yml` 的 `commercial-integ` matrix | 失败时完整 CI 为红 |
| `nightly-1` … `nightly-5`（5 片） | `v5-integ-nightly.yml`,每日 03:00 沪时 | 开工单,不阻塞 PR |

PR 门第一梯队绿 = **能注册、能收到验证信、能登录、refresh 家族被盗会整族吊销、
下单加积分、同一 request_id 只扣一次钱、会话 tape 能落 PG 也能读回、迁移链能从零
重放且校验和不漂、每张新表都登记了保留策略**。

模型发布演练 A–E 各用独立测试库，整组放到 `pr-1`，与 `pr-3` 的两组全量迁移重放错开。
两片仍各在独立 runner 中以 root 执行、片内串行，不共享数据库或放宽超时。
按 #1764 修复头的实际 TAP，31 个用例从 397 项的分片移到 567 项的分片，
两片下界分别收紧到 598 和 366。后续以清单和 `npm run lint:integ-tiers` 为准。

分片不是为了好看:PR#131 当初就是 integ job 撞 45min 全局 timeout,把合并卡死
8 天。每片在清单头声明 `# max-minutes: N` 预算,超预算的正确处置是**拆片**,
不是调大 timeout。

### 四条判绿判据(刻意比 unit 的基线 diff 严)

`diff-known-failures.sh` 只比"失败集 ⊆ 基线",skip 掉的、根本没跑的、TAP plan 被
截断的,它一律当绿。integ 恰恰是最容易"静默不跑"的一层 —— 实测坏连接串下
`settleUsage.integ` 输出 `# tests 16 / pass 0 / fail 0 / skipped 16`,**exit 0**。
照抄那套等于把 fail-open 换个地方复现。`commercial-integ-gate.sh` 要求四条同时成立:

| 判据 | 含义 | 防的是 |
| --- | --- | --- |
| G1 | 失败集 ⊆ 基线 | 新增回归 |
| G2 | `skipped == 0` | fixture 缺失被当成"通过" |
| G3 | `executed >= min-tests` | 用例被删 / 被 `--test-only` 圈掉 |
| G4 | TAP `1..N` 存在且 N == 实际测试点数 | 进程中途死掉、输出被截断 |

`min-tests` 写在各清单头。**用例只增不减**,所以它取"当前实测用例数"即可;
有人删用例导致低于下界,门会红,这是刻意的。有意删用例时同步下调并在 PR 说明。

### fixture fail-closed 必须对每种 fixture 逐一成立

- PG:`REQUIRE_TEST_DB=1`(gate 脚本无条件 export,CI job 又设 `CI=true`)。
- Redis:此前 20 个用到 `TEST_REDIS_URL` 的文件只有 6 个在缺 Redis 时抛,其余 14 个
  静默降级(HTTP handler 干脆不装配)—— "绿"只证明了没跑。现已统一补
  `if (!redis && REQUIRE_TEST_DB) throw`。
- docker:`agentSupervisor.integ` 用 `REQUIRE_TEST_DOCKER`(CI 上恒真,GitHub runner
  自带 dockerd);本地开发机没 docker 仍可 skip。

### 漂移门

`npm run lint:integ-tiers`(`scripts/check-integ-tiers.ts`,范式同
`scripts/check-schedulers.ts`)守 5 条规则:每个磁盘上的 integ 文件必须被某清单
收录 / 清单里的路径必须存在 / 不得重复登记 / 每清单必须声明 `min-tests` 与
`max-minutes` / 至少有一个 `pr-*` 清单。没有这条门,一年后又会攒出一堆谁也不跑的
用例 —— 这正是本次审计发现的那 110 个的成因。

## 已知风险(交集成者首跑观察)

1. **依赖安装方式**:仓库同时存在 `bun.lock` 与 `package-lock.json`。CI 沿用
   v3 先例 `npm ci`(本地验证过 `npm ci --dry-run` 与 package.json 同步,
   exit 0)。若后续以 bun.lock 为唯一权威并停止维护 package-lock.json,
   两个 workflow 需同步改造(setup-bun + `bun install --frozen-lockfile`)。
2. **本地基线与 CI 环境差异**:基线清单产自本机(node v20.20.2,本地
   node_modules 与 lockfile 有漂移)。GitHub 2-core runner 上失败集可能有
   出入 —— 首跑若出现 `[NEW]` 且能确认是历史失败换了环境现形,按上节规则
   补一行;若基线条目稳定不再失败,删行。
3. **负载敏感 flaky**:`assertPlatformDefaultModelConfigured` 与
   `v3 supervisor.ensureRunning — open-migration guard (R6.11 §13.3)` 在本机
   多轮间出现/消失,已收进基线。web-react 的
   `MessageRenderer … 懒加载 chunk` 用例在机器高负载下会 5s 超时(单独跑
   全绿,未入任何基线);web-react job 若偶发红,先重跑再怀疑回归。
4. **service containers**:PG/Redis 的端点与服务配置以当前工作流及上方本地 fixture 一节为准。
5. **workflow_dispatch 可见性**:GitHub UI 的手动触发入口要求 workflow 文件
   存在于仓库默认分支;在此之前只有 push/PR 到 feat/v5-aurora-rewrite 会触发
   (对该分支的 push/PR 事件按事件所在 ref 读取 workflow,不受默认分支限制)。
6. **biome lint 尚未进 CI**:`npm run lint`(`biome check packages`)当前
   **3657 error / 38 warning** 存量(2026-07-26 实测,退出码 1)。直接挂进 CI 会让
   所有 PR 永久红,等于把 required check 变成噪声。正确顺序是先立"新增文件必须
   干净"的增量门(biome 只扫改动文件),再分批清存量,最后才把全量 `npm run lint`
   提为硬门。本轮只把 `lint:scheduler-wiring` 与 `lint:agent-containers-sql`
   两条**已经是绿的**规则挂进 lint job。
8. **`lint:migration-order` 暂未挂进 lint job**:改 `.github/workflows/*` 需要
   `workflow` scope,当前 gh token(OAuth,scopes: gist/read:org/repo)没有,push 会被
   GitHub 直接拒。折中是把同一套规则**对真实仓库状态的断言**放进
   `scripts/__tests__/migrationOrderGate.test.ts`,由已在 CI 里的 `test:v5:ops` 执行 ——
   强制力等价,只是报错落在 v5-ops job 而不是 lint job。拿到 workflow scope 后可以把
   `npm run lint:migration-order` 直接加进 lint job 与 `check:v5`(两处必须同时加,
   否则 `check:ci-parity` 红)。
7. **`test:v5:ops` 仍是显式文件清单**:`scripts/__tests__/` 下有
   `v5ModelAuthorityRollback` / `v5MutationLease` / `v5RuntimeReleaseLib` /
   `v5SelfhealDrillSafety` 四个测试文件,全仓无任何 script / workflow / 文档引用
   —— 写了从来没跑过。本机实跑 4 个文件共 40 断言,其中
   `v5 runtime-release lib (hotcfg core)` 一条红(疑与本机 docker/权限环境有关,
   未定性)。因为不能带着红进 CI,本轮只补挂了 `knownFailuresGate.test.ts`,
   其余四个连同"改成递归 `find` 发现"一起留到下一轮。

## 单主干统一：selfhost 双轨 CI 已退役（OCV5-1165）

- 已删除 8 个仅在 `feat/v5-selfhost` 分支触发的冗余 workflow：`v5-selfhost-{commercial,gates,tests,web-react,release-gates,gate-receipts,host-memory,security-weekly}.yml`。CI 以本文所述 `v5-ci.yml`（`paths-filter` 分流）为唯一主干 CI。
- `deploy/v5/selfhost-release-gates.json` 的每个 gate 改为书面 `ciExempt`（由 dogfood 发布列车 + 主干 CI 守护）；`scripts/check-release-gate-parity.ts` 的 CI 腿仍以冻结 fixture（`scripts/__tests__/fixtures/release-gate-parity/`）回归覆盖。
- 部署统一入口：`scripts/deploy-v5.sh --env=dogfood|prod`。`--env=dogfood` 在加载任何 `KL_HOST`/Caddy 逻辑之前 `exec` 到 `scripts/deploy-v5-selfhost.sh`（透传其余参数）；`--env=prod` 与缺省等价，仍走 kl-mirror 商业生产轨（零变更）。
