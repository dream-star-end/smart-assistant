# 个人版网页预览：主槽退出后的恢复（OCV5-1330）

只恢复本机自用账号已就绪的兼容预览。容器端在断连时销毁页面，因此恢复的是**原始目标与视口**，不是迁移 Chromium 内存、编辑内容、登录状态或浏览历史。绝不回放点击、文字、导航等用户输入。直连 iframe 仍走原有心跳和兼容回退；本改动不启动额外隧道。

1. 旧 Master 正常退出时，仅已取得本地代际保护的 uid 3 连接使用 1012 / selfhost_preview_restart。普通关闭、设备替换、权限拒绝、异常断网、隧道和其他用户均不发此信号。主槽切换但旧通道仍健康时不主动拆连。
2. 收到完整信号且原画面已就绪，Web 才以原 URL 和视口申请一次新票（direct=false、resumeOnly=true）。清除旧帧游标、选区和导航，忽略旧连接延迟事件及仍在解码的 JPEG。不使用重试定时器，不从丢失权限的旧票恢复。
3. 新 Master 走原 JWT、活跃账号、目标校验、一次性票和容器签名链；只在个人版本机交接能力存在时确认恢复票。普通票优先：恢复不可撤销已签发待用的普通票，亦不可挤走已连接的预览。未确认支持、取票失败或尚未 ready 再次断开，回到手动重试。用户关窗或切换设备后迟到的回复不得再拨号。

## 验收与回退

使用仓库测试互斥执行：

```sh
bash scripts/test-mutex.sh commercial 'node --import tsx --test packages/commercial/src/__tests__/{containerPreviewBridge,containerPreviewTickets,directContainerPreview}.test.ts packages/commercial/src/http/__tests__/containerPreview.test.ts'
npm run test:web-react -- src/hooks/useContainerPreview.test.tsx src/components/ContainerWebPreview.test.tsx src/lib/containerPreview.test.ts
```

隔离联调使用 Chromium、Web hook、两个独立 Master 票仓、实际 JWT 路由和两座 WS 桥；数据库与容器只提供测试替身。先在旧连接输入一次，再关闭旧桥，观察两次鉴权、两个已消费的一次性票、序号 93 → 1、输入只到旧桥一次，以及关闭后代际保护释放。不要把隔离联调当成线上用户操作。

发布后核主进程与 Web 构建产物两端，不为验收人为断开用户预览。旧版 Web 不识别新信号，旧版 Master 不会确认恢复票；混合版本均可手动重新打开，不为回退重启入口。
