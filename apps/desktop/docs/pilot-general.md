# PC 主会话 Computer Use

0.7.0 将桌面交互作为主会话的 **Computer** 工具，不再启动独立的 Pilot 规划回合。不调用 Skydive 私有接口，也不把 Agent 工具协议称为 OpenAI 原厂 computer_call。模型和授权沿用当前对话。普通网页、纯云端、只读、委派和无桌面通道的进程不会因为有桌面客户端就得到此工具。

## 链路

1. 快捷条将最终用户文本送到当前已验证的产品页，使用当前主对话的发送路径。页面回执仅用于交互反馈，不是工具执行许可。
2. PC Gateway 的 DesktopNodeToolHost 在允许的交互主会话上，把 Computer 与原有六项工具一起注册。私有端口来自 Electron 主进程派生的 utilityProcess；不另开 HTTP 服务或向产品 WebView 注入 Node 权限。
3. 先用 list / open / focus 找到目标，observe 获取有限控件和短时 frame；按需 screenshot 只分享获准窗口。帧与对话、回合和控件绑定。支持 click、doubleClick、move、scroll、drag、key、type、mark、clear。坐标操作绑定获准截图，执行前重查，而不是把旧截图的点应用到新窗口。
4. 执行器先冻结动作并返回风险摘要。Gateway 复用原有权限链；批准后只提交相同身份和请求编号，不重传或接受替换参数。每台电脑一次只执行一项。中断或无法确认时，不自动重放写入。
5. Electron 负责本机访问、UIA/AX 及截图；展示事件不得包含输入正文或截图。回读结果给本轮模型，状态变化不是业务成功证明。文件保存、外部提交等必须有独立证据。

## 回归

在仓库根目录执行：

```sh
npm --prefix apps/desktop run check
npm --prefix apps/desktop run typecheck
npm --prefix apps/desktop run test:conformance
npm --prefix apps/desktop run build:gateway
node --import tsx --test scripts/check-desktop-computer.mjs
node --import tsx --test packages/gateway/src/remotePool/desktopComputer.test.ts
PILOT_CHROMIUM=/path/to/chrome node apps/desktop/scripts/check-pilot-ui.mjs /path/to/evidence
```

第一轮随包探针命令见 [Windows 构建说明](../../../docs/V5_WINDOWS_DESKTOP.md)。它在无端口、已绑定项目和无文件夹授权三个场景检查工具目录、权限、文件边界和最终回执，使用模拟身份、模型和 OS。协议回归与真实 Chromium 页面交互都不是已签名客户端真机验收，不能冒充跨平台成功率或时延指标。

仓库保留旧版评测材料用于回归和历史对照。旧的专用决策客户端、任务规划器和操作流程执行器不参加新安装包的运行。不要把旧模型的评测结果用于主会话工具。正式盲测仍需独立封存题单、冻结版本、禁用应用专用流程、用真实终态独立打分，并分开报告指引、执行、停止和失败接管。
