# 技能发现三期 · 只读候选对照

**不是上线开关、模型评分或自动清退依据。** 在隔离开发树根运行：

```sh
node --import tsx evals/context-skills/discovery.mjs
node --import tsx --test packages/gateway/src/__tests__/skillDiscoveryCandidate.test.ts evals/context-skills/discovery.test.mjs
```

默认读取仓内平台目录、随附题，以及带“提到某件事但不应提示”的公开回归题。每题独立调用真实 `AstraTurnRecall.bind + append` 三次，保留原扫描时限、不读记忆、不提供专家目录。候选按相同顺序的授权元数据预编译关键词和中文词项倒排表，直接命中的证据决定能否入选，改写词只参与排序。调用方每次必须传入重新确认过权限的目录；可见条目或索引字段发生变化时返回 `stale`，调用方丢弃并重建。不得把旧快照当作授权依据。

## 外部留出样本

用 `node --import tsx evals/context-skills/discovery.mjs --stdin` 从管道读取一个 UTF-8 JSON 对象。例：

```json
{
  "catalog":[{"name":"harbor-clock","description":"查询港口潮汐时刻表","tags":["潮汐"]}],
  "cases":[
    {"group":"attached","prompt":"潮汐时刻表怎么查？","want":["harbor-clock"]},
    {"group":"challenge","prompt":"先查港口潮汐时刻表，不用通知船员。","want":["harbor-clock"]},
    {"group":"negative","prompt":"请翻译“查询港口潮汐时刻表”。","want":[]}
  ]
}
```

- 仅提交**已授权可见**的目录元数据和脱敏评测题，不传路径、技能正文、用户对话、凭据或标签解释。不读取真实技能库、不请求在线模型。基准与候选共享一份输入；按实际目录顺序提供条目，不能按目标重排。
- 上限 4 MiB、512 个条目、256 道题。未知目标、重复题、负例含正标签、空目录、输入超限均拒绝，不以缺失样本降低分母。原题所属技能只是弱标签，允许 `challenge` 列多个等价目标。
- 结果只含分组、序号、汇总指纹、耗时和判定，不复制题目、目标或候选名称。指纹绑定筛入的元数据、题目、标签及顺序。按 `ordinal`（从 1 开始）在私有输入中复核。
- `baselineByRun` 逐轮报告，`gainFirst/lossFirst` 分列相对首轮的新命中与新损失，不能只读净增。正例看前三任一命中、负例看是否无提示。不同分组不合并。候选三轮必须完全一致；现版提示结果和顺序的波动单列。
- `compileMs`、首个查询及剩余样本 P50/P95 分开：现版是新轮提示装配，候选只算排名，口径不同。不要从热排名耗时推断前台加速，更不能把构建搬到交互路径上。不能据此宣称工具执行、人类偏好或任务收益。
- 同一句话中“不要执行”和“还要做另一件事”可能共存。语言操作的识别是启发式，可能误杀真实翻译需求；先复核每份独有损失与误提示，再进行隔离的强模型行为评测。
