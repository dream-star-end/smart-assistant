# 用量、双钱包积分与计费

## 界面入口
- **「设置 → 账户」**（或点左下角头像/积分余额卡），顶栏含两个子标签（旧 `usage` 深链自动映射至此）：
  - **总览**：查看当前订阅计划、双钱包积分余额（套餐期内额度 + 永久钱包额度）、周期刷新进度、近 7 天/30 天收支图表与账单流水；点击「升级/管理」打开订阅与加量包中心。
  - **用量明细**：按时间窗口查看**按日用量明细**与**按模型用量**汇总。

## 计费口径与安全边界
- 整笔费用按 `computeCostFen` 向上取整到分，1 积分 = 100 分；四维原始单价为分/百万 token，公开展示的每千 token 积分价已含模型倍率。
- 查看本人聚合统计、套餐与余额可直接只读执行，默认不拉全量流水，也不因余额高而推销。
- **付款、充值、订阅切换与加量包（仅指引，不可代办）**：涉及真实资金的下单与支付必须由本人在第一方安全支付页完成；未核实支付成功绝不声称充值到账，明确告知套餐重置期内积分不可累计等规则。

## 运行时只读操作（以 `oc-system catalog` 为准）
- `oc-system read billing.usage.report --args '{"window":"7d","project":"all","includeLedger":false}'`：
  - `window` 支持 `24h` / `7d` / `30d`（默认 `7d`）；`project` 支持 `all` / `none` / 看板项目 UUID。
  - 默认不含账单流水；传 `includeLedger:true` 才读账号级流水（不随项目筛选）。聚合结果为展示快照。
- `oc-system read billing.plans.list --args '{}'`：读取本人可用充值/加量包方案（含首充资格；`amount_cents` 与 `credits` 为十进制字符串；`period_scoped:true` 入期内额度，`false` 入钱包；只读不建单）。
- `oc-system read billing.subscription.plans --args '{"scope":"user"}'`：读取个人（`user`）或企业（`org`，按每席位）订阅方案。
- `oc-system read billing.subscription.get --args '{}'`：读取本人当前订阅与双钱包余额（不初始化免费套餐，`initialized:false` 表示尚无订阅记录）。
- `oc-system read billing.order.get --args '{"orderNo":"<订单号>"}'`：只读本人指定订单的状态、金额、积分与时间（绝不返回支付凭据或回调，订单存在不等同已付款）。
