# 个人版浏览器聊天长连接（OCV5-1330）

适用范围：Linux selfhost 双槽、Web、uid 3 的 admin。不是桌面、预览、终端、移动端或商业版入口。不改变 frontdoor、隧道、切流调度、RPC、远端绑定、账号与结算规则。

## 为什么不重启入口

18790 的常驻 frontdoor 只管 TCP。切槽后既有管道仍通往旧 Master；直接重启常驻服务会一起切断所有 HTTP Upgrade。这里让原有入口继续管 TCP，在原 Master 收到**新的**浏览器 Upgrade 时交出已接受的回环 TCP 描述符。外侧 TCP 不随接收它的 Master 退出。浏览器的旧连接不被主动迁移。

1. 完整鉴权后的普通浏览器连接收到 `sys.chat_offer` v1。仅下一次自然连接允许同地址追加 `?ingress=1`。客户端不创建第二条并发连接，不持久化身份。旧客户端、其他账号、桌面、无接收者、未启用、非回环、非标准握手和带提前数据的请求走原处理器。
2. Master 复核 JWT、角色与用户；在私有目录中核对启用标志和 Unix socket。经一次性 helper 传递已暂停的 FD 和最小握手头，父进程关闭自己的副本。提交后不二次接管。失败由原客户端的断线逻辑处理。凭证不进 URL、argv、日志或持久化文件。
3. 独立服务仅使用私有 Unix socket，校验对端 UID、文件权限和 TCP 两端回环地址。Python 仅转接字节流，Node 终止外侧 WS；每次上游连接都走固定 127.0.0.1:18790 的普通聊天鉴权，带 `?via=chat-v1` 而非接管参数。没有受信用户头，不自行签发凭证、解析业务或操作数据库。
4. 只在上游 4509/server_restart 或 1006 后，实时读取原 frontdoor 的私有 GET /status。严格要求代数前进且槽名改变；不按定时器查状态。不认客户端提供的路由。新 Master 重新校验 token、账号状态、模型权限与容器端点，只有收到匹配槽的 `sys.chat_attached` 才允许接管。原 JWT 到期需重新登录或按原客户端流程刷新；不绕过鉴权。
5. 切换时向浏览器索取当前 `inbound.hello`，使用客户端自己的会话、在途标识及游标。只接受当前代数，转交时去掉本地代数标识。仅暂存**从未交给上游**的帧，先移出再发；不重放已经写出的请求或工具，不伪造 ACK、不启动自动重试。状态检查失败、权限拒绝、目录错误、队列超限或等待超时均不降级到其他账号、模型或旧槽。上限 64 个连接、每连接 128 帧或 4 MiB、等待 12 秒。

## 启用、退回与证据

- 先由正式列车发布，核对实际主槽的服务代码、脚本、Python 3.12、ws 依赖、私有控制口和打包客户端。目标主槽与浏览器支持协商后才能验证实际保持。早期回退到不支持协商的 Master 时将按普通重连恢复，不能保证原物理连接。
- 服务文件 `deploy/v5-selfhost/openclaude-v5-selfhost-chat.service` 独立安装；不改现有单元，不给隧道加路由，不切端口。启动前验证 unit，已有服务不可覆盖重启。就绪依据是独立进程 cwd、私有目录 0700、handoff.sock 和 accepting 的所有者/权限，不能只看 active。
- 退回：给该独立服务的 MainPID 发送 SIGUSR1 撤下 accepting。此后新请求走原 Master，既有通道自然退出；不对有在途的服务执行 restart/kill。SIGTERM 关闭接纳后等待既有连接退出，不设强杀截止时间。
- 隔离测试：`bash scripts/test-mutex.sh commercial 'node --import tsx --test scripts/__tests__/v5-selfhost-chat-ingress.test.mjs packages/client-core/src/__tests__/socketCore.test.ts'`。真实 frontdoor、TCP、FD、WS、JWT、生产握手；槽切换/回退用隔离控制口，业务消费者回显，不调用收费模型。业务单写与结算另查真实跨槽 dispatch、工具 ID、tape 和 journal。
- 线上验收必须区分普通连接、已接管连接和接管后成功恢复。只有实际接管连接跨自然切流、客户端取得新游标且无重复派发/结算才算该阶段完成。不能从 PR、部署、服务就绪或隔离测试直接推定。
