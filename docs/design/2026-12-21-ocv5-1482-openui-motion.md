# OCV5-1482：OpenUI 第七期动态实验设计

## 目标

在现有 OpenUI 编译器与宿主渲染器之上增加可审计的动态教学演示，让模型能把同一个离散状态同时交给图解、指标、结果卡和趋势组件。目标是接近 GPT Intelligent UI 的「可探索解释」，不是把模型输出升级成任意脚本或物理仿真引擎。

## 方案

- 新增受控 `Playback(value,title,labels,details,stepMs?)` 组件，帧数限制为 2–24，步长限制为 240–5000ms。
- Playback 只通过 OpenUI reactive state 写回整数帧；`Diagram`、`Outcome`、`CompareTrend` 等组件引用同一个 `$i`，因此每次切帧保持数据、图解和说明一致。
- 交互仅包括用户主动播放、暂停、下一帧、进度滑块和已有 `ResetButton`。自动播放到最后一帧即停止，不循环；手动下一帧在末帧保持不变。
- 每帧均有短标签和 `aria-live` 说明。标题、标签和详情在宿主侧截断，非法或不匹配的帧数据只显示安全降级文案。
- 检测 `prefers-reduced-motion` 后关闭自动播放，仍保留逐帧按钮和滑块，保证信息可达而不是只依赖动效。

## 安全与性能边界

- 继续使用真实 OpenUI 编译器/渲染器；模型不能注入 HTML、CSS、SVG、SMIL、URL、JavaScript、keyframes 或自由时间轴。
- 仅允许有界离散帧，不提供 RAF、无限循环或任意网络/工具调用。组件只注册在现有 library 和 reactive fields 白名单中。
- 定时器为单步 `setTimeout`，每次渲染清理旧 timer；最短 240ms 避免高频状态写回，最长 5 秒避免假死。播放结束自动停用。
- 状态写回沿用现有 `useStateField`/session 持久化路径，不另建后台动画线程；回放夹具使用离线合成数据。

## 验证

- Vitest 覆盖播放、暂停、下一帧、复位、非法详情和 reduced-motion；与既有 Diagram/DesignQuality/VisualInteraction 共 43 项通过。
- Node TAP 商业协议测试覆盖 Playback 文案与 reduced-motion 约束（23 项通过）。
- 真实浏览器回放使用 Chrome、真实 OpenUI 编译器/渲染器，覆盖 360/960px、浅色/深色、正常/reduced-motion 共 8 组；验证 ARIA、共享帧、复位与无横向溢出。

## 后续演进

下一阶段可在不放宽宿主白名单的前提下增加更多离散实验模板（例如分支比较、逐步筛选和可逆参数扫描），并记录渲染耗时与状态写回次数。若未来需要连续动画，应先引入宿主拥有的专用时间轴/采样器和预算门，再考虑编译器语义；本期不把连续仿真或任意动画 DSL 暴露给模型。
