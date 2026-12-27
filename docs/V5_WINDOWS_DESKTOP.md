# 从简 Clarvy · V5 Windows 桌面端

本文说明源码和验证要求，不代表某版本已发布或已通过真机验收。代码在单主干
`feat/v5-aurora-rewrite` 的 `apps/desktop/`，Windows x64 使用 NSIS，macOS 共用桌面代码。

## 1. 运行边界

桌面端不只是网页薄壳。云端模式复用 Web 会话；本机模式多了一条执行路径，随包网关在这台电脑上运行原生工具。
认证、调度、计费和模型推理仍依赖服务端；“本机”不是离线推理，也不要求用户配置模型密钥。
默认未开跨设备访问时，同账号普通浏览器不会因为桌面配对而获得本机能力。

## 2. 架构与权威源

```text
Clarvy.exe（Electron main / BaseWindow）
├─ 本地 app://aurora-shell · 受限 preload IPC
├─ 产品 WebContentsView · 当前站点 V5 Web → 服务端会话与路由
└─ 本机执行（utilityProcess）
   ├─ Host · 设备隧道、回环代理、审批桥、网关生命周期
   └─ Gateway · 会话工作区、工具上下文、DesktopNodeToolHost
```

主进程代 Host 创建网关进程，不依赖 `ELECTRON_RUN_AS_NODE`。Host 接收经设备隧道派发的消息，转交回环 Gateway；
网关经 Host 代理访问云端，Master 内部路由与 egress 分开限制。产品页不直接控制进程、读写磁盘或持有设备密钥。

### 2.1 打包与目录

- `apps/desktop/scripts/build-desktop-gateway.mjs` 将共享网关及依赖打为独立 ESM。安装时 Host、隧道和网关等由 `electron-builder.yml` 解包，Windows 网关入口为 `resources/app.asar.unpacked/dist/desktop-gateway/index.mjs`。安装包不使用开发入口覆盖，也不依赖本机源码、tsx 或测试中继。
- 开发与打包共用 `scripts/start-desktop-gateway.mjs`。Host 过滤继承的运行配置，再注入本次设备与账号的配置。网关先初始化 profile，再加载依赖路径的模块。不应拿服务端容器环境变量或安装目录当工作区。
- 0.7.0 起用户可以在设置明确启用本机而不添加项目文件夹，未授权项目时使用隔离对话工作区。项目绑定目录与未绑定 `isolated_v1` 的 `<设备 profile>/gateway/workspace/sessions/<会话 ID>` 分别作为当轮工作目录，优先于设备默认目录。审批和目录边界检查仍生效。
- 仅桌面原生工具上下文允许在无 MCP 服务时生成显式空清单；仍须有可读的 MCP 配置及 settings。原生工具不是通过安装容器版 MCP 服务获得的。

### 2.2 就绪与失败诊断

`apps/desktop/src/localExecution.mjs` 按一次 Host 生命周期判断状态。设备心跳、进程存在或 HTTP 200 均不能单独证明可以接单。

1. **starting**：网关检查私有目录可写、授权配置已启用且必需，用临时目录生成上下文，核对工具清单并真实写入、读回探针文件。自检不触碰用户项目、不发模型请求。
2. **routing**：Host 校验本机 `/healthz` 的 `desktopExecution`（回执和路由版本、本次 `bootId`、三项能力），拒绝云端文件代理。网关运行、`executionReady`、无降级或错误且隧道已注册后，主进程请求 `POST /api/desktop/routing-mode`。
3. **ready**：当前账号、设备和 Host 未换，服务端明确确认成功、设备存在、设备 ID、模式与兼容版本。断线失去就绪；同一 Host 重连可复用已确认的路由，不重发原消息。主动切云端、退出或换实例后，旧回执不得恢复本机。
4. **failed**：检查 Host 错误和路由响应；未通过就绪检查不能把本轮偷偷交给云端。设备就绪后仍可能有单轮失败，须按请求 ID 另查派发、工具和远端服务。

| 阶段 / 诊断码（来自不同层，不一定显示在界面） | 首查项 |
| --- | --- |
| `folder` / `PROJECT_MOVED` | 未选设备目录，或全部授权目录已不可访问；重新选择有效目录，不要扩大权限。 |
| `DESKTOP_WORKSPACE_UNAVAILABLE` (71) / `DESKTOP_TOOLS_UNAVAILABLE` (72) | 分别查应用数据目录、磁盘空间，或临时目录、工具上下文与读写自检。 |
| `DESKTOP_AUTHORITY_UNAVAILABLE` (73) | 核对站点、登录和设备授权配置，重新连接；不要手填密钥。 |
| `GATEWAY_ENTRY_MISSING` / `DESKTOP_PROTOCOL_MISMATCH` / `GATEWAY_FILE_PROXY` | 核对同一安装包内的 Host、网关入口及回执版本；不要混装或回退到开发脚本。 |
| `DESKTOP_BOOT_MISMATCH` / `GATEWAY_HEALTH_TIMEOUT` / `LOCAL_TIMEOUT` | 退出其他实例，区分旧进程占用端口、网关未响应、隧道或路由超时。 |
| HTTP 409 `DESKTOP_ROUTE_VERSION_MISMATCH` | 对齐客户端和服务端路由版本，勿通过放宽代理白名单排障。 |

### 2.3 路由兼容

代理路径和方法以 `packages/commercial/src/http/desktopInternalDispatch.ts` 为准。变更后用
`node_modules/.bin/tsx apps/desktop/scripts/sync-desktop-routes.ts` 生成 `apps/desktop/src/host/desktopRouteContract.mjs`，勿手改两份。
切本机时请求携带 `route_contract`；Master 代理另送 `x-openclaude-desktop-route-version`。服务端允许旧客户端省略版本；
当前客户端仅把旧服务端**缺省**的路由版本当作 v1，不接受显式冲突、空值或其他设备的确认。切回云端不要求本机版本协商。
该兼容规则不适用于本机健康回执：缺失或过期的回执不能就绪。

- [Computer](../apps/desktop/docs/pilot-general.md) 只在具备私有父端口的桌面 Gateway 主会话提供。权限卡与设备范围由本机 Host 校验，工具动作由 Electron 主进程在匹配的已授权窗口执行。不要在云端创建等价的系统输入端点。

## 3. Electron 安全模型

### 3.1 主窗口

主窗口必须同时满足：

- 产品页锁定当前受信服务器配置的 origin；更换实例重建产品视图，不从任意启动参数切站。
- `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、
  `webSecurity: true`、`allowRunningInsecureContent: false`。
- 不注入通用 preload，不把文件系统、shell、进程或任意 IPC 暴露给远端 renderer。
- 不覆盖 `certificate-error`，TLS 验证失败即失败。
- 拒绝 `<webview>` attach；普通 renderer 新窗口默认拒绝。

开发环境可允许显式 URL 覆盖，但必须由 `app.isPackaged === false` 硬门控制，并只接受明确的
`http://127.0.0.1`/`http://localhost` 开发地址。测试开关不得改变 packaged app 的生产 URL。

### 3.2 导航、外链与 OAuth

- 主产品窗口保持在固定 V5 origin；`http:`、`file:`、`javascript:`、`data:` 和自定义协议等导航拒绝。
- 普通跨站链接只允许 `https:`，经 `shell.openExternal` 交给系统默认浏览器，绝不自动执行下载；
  仅额外允许经过控制字符与 CRLF 校验的 `mailto:` 交给系统邮件应用。
- 登录与连接器 OAuth 不能简单交给系统浏览器：callback cookie/session 必须回到 Electron 的
  登录 session。OAuth 应使用隔离授权窗口，和主窗口共享持久 session；授权窗口只允许 HTTPS
  跳转，回到 V5 callback/origin 后关闭或把结果交回主窗口。
- OAuth provider 可能来自管理员审核后的连接器配置，不能靠一份会腐烂的硬编码域名全集；
  但任意跨源页面也不得进入拥有桌面能力的主窗口。隔离窗口没有 Node/preload/IPC 能力。

### 3.3 权限与下载

- 权限请求同时校验请求 origin、顶层页面和权限类型，默认拒绝。
- 麦克风只对固定 V5 origin 的音频采集放行；摄像头不能因同属 `media` 被顺带放行。
- 剪贴板只放行产品实际需要的最小写能力；定位、MIDI、串口、USB、HID、蓝牙、屏幕捕获、
  任意通知等未登记能力全部拒绝。
- 下载只接受来自 V5 origin/受信响应的用户发起请求；清洗 Windows 保留名、路径分隔符和控制
  字符。可执行/脚本类扩展名要显式告警，下载后绝不自动打开或运行。

### 3.4 持久化与更新

不能每次启动清空 cookie、IndexedDB、localStorage 或 Service Worker；这样会破坏登录恢复、
长会话镜像和 V5 自带前端更新握手。桌面壳升级与 Web dist 更新是两条独立版本轴。

桌面端支持检查更新；仅接受匹配受信站点、平台与架构的升级，核验下载哈希并由用户确认安装。
升级失败不得删除用户 profile。下载哈希不能代替发行者签名。

## 4. 本地开发与验证

仓库根目录，使用 `.github/workflows/v5-desktop.yml` 的 `DESKTOP_NODE_VERSION` 和 OpenSSL。模拟首轮需内置 SQLite 支持 `DatabaseSync.function`（Node.js 22.13 起）；这是验收机要求，用户无需安装 Node.js。根依赖用于构建和跨包验证，Electron 使用独立 lockfile。以下示例为 Bash：

```bash
npm ci
npm --prefix apps/desktop ci
npm --prefix apps/desktop run build:gateway
node --check apps/desktop/dist/desktop-gateway/index.mjs
npm --prefix apps/desktop run typecheck
npm --prefix apps/desktop run test:conformance
npm --prefix apps/desktop run check
node_modules/.bin/tsx --test packages/commercial/src/__tests__/desktopRouteContract.test.ts
node_modules/.bin/tsx --test packages/gateway/src/__tests__/{desktopNativeContext,desktopWorkspaceEnv,desktopProjectRoots}.test.ts
```

独立网关首轮（测试夹具必须留在安装包外）：

```bash
fixture="$(mktemp -d)/desktop-turn-relay.mjs"
node_modules/.bin/esbuild apps/desktop/test/fixtures/desktop-turn-relay.mjs --bundle --platform=node --format=esm --outfile="$fixture"
node apps/desktop/scripts/smoke-installed-turn.mjs apps/desktop/dist/desktop-gateway/index.mjs "$fixture"
```

Windows 安装后，将首个脚本参数换成安装目录内 `resources/app.asar.unpacked/dist/desktop-gateway/index.mjs` 的绝对路径。
脚本使用相邻的 Host 模块、实际网关、回环 WebSocket、双向 TLS 和临时文件，模拟身份、上游模型与审批选择；验证未绑定和绑定两种首轮、允许与拒绝写入、读回、越界拒绝、文本及结束帧。
它由 Node 启动，不覆盖 Electron 登录、真实设备隧道、真人审批或线上推理。

有图形环境时运行 `npm --prefix apps/desktop run smoke` 检查离线双视图；
`npm --prefix apps/desktop start` 启动开发客户端。构建目标平台安装包用 `dist:win` 或 `dist:mac`。

## 5. 构建与发布范围

`.github/workflows/v5-desktop.yml` 对命中路径的主干 PR、push 及 `desktop-v*` 标签运行；`Desktop app gate` 汇总以下检查：

- 契约与构建：类型、客户端一致性、桌面代理与服务端 mTLS 路由矩阵；打包网关语法和模拟首轮。
- Windows：独立安装依赖、测试、NSIS、解包后双视图和 Host IPC 冒烟、静默安装、已安装程序冒烟及上述首轮、卸载、SHA-256。
- macOS：DMG/ZIP，匹配构建机架构的冒烟及哈希。不能据此推断 Windows 真机已验收。

仅标签在门禁通过后进入 Release；个人版使用站点专属预发布标签，不接管 Latest，详见[安装包与默认站点](../apps/desktop/README.md#安装包与默认站点)。
纯桌面改动不部署服务端。共享网关或服务端也有变动时，须分别验证对应交付：服务端上线不会替换用户已安装的本机网关。

## 6. 验收矩阵

| 层级 | 必验项目 | 通过标准 |
| --- | --- | --- |
| 纯策略 | URL、外链、OAuth、权限、下载文件名 | 正反例单测均通过，未知输入 fail-closed |
| macOS 本地 | `check`、离线 `--smoke-test`、当前平台 `pack` | 零公网依赖，进程退出 0，包结构完整 |
| Windows CI | 独立 `npm ci`、check、NSIS、unpacked smoke、SHA-256 | 安装后模拟首轮通过，installer 恰好一个 |
| Windows 10/11 真机 | 安装、启动、快捷方式、卸载 | 普通用户可安装；卸载不误删浏览器/其他应用数据 |
| 本机执行 | [真实账号验收清单](../apps/desktop/docs/desktop-local-mode-manual-test.md) | 绑定与未绑定首轮、读写、拒绝、隔离、重连和升级分别留证 |
| 登录 | 密码登录、刷新恢复、退出、LinuxDo OAuth | callback 回到同一 Electron session，重启仍保持预期登录态 |
| 连接器 | GitHub 与至少一个动态 OAuth connector | 隔离授权窗完成往返，主窗口不获得跨源桌面能力 |
| 核心聊天 | 新建会话、流式回复、停止、重连、长会话恢复 | REST/WS 正常，无空白回复或重复 turn |
| 文件/媒体 | 上传、下载、图片预览、麦克风语音 | 用户手势生效；权限最小；危险下载不自动执行 |
| 导航攻击面 | `file:`/`javascript:`/`data:`、恶意 popup、webview | 全部拒绝；HTTPS 普通外链只进系统浏览器 |
| 签名发布 | installer/exe 签名、时间戳、哈希 | `signtool verify /pa /all /v` 通过，SHA-256 与发布页一致 |

## 7. 未签名包与 SmartScreen

CI 当前生成的是未签名内测包。Windows 会显示“未知发布者”，SmartScreen 也可能拦截；这不是
可通过改文件名或关闭系统保护解决的问题。禁止把未签名 artifact 伪装成正式版或指导普通用户
永久关闭 SmartScreen。

内测人员必须从受控 CI run 下载，并对照同一 artifact 内 `SHA256SUMS.txt`：

```powershell
# 将路径替换为本次下载的安装包
Get-FileHash -LiteralPath '.\Clarvy-Setup-<version>-x64.exe' -Algorithm SHA256
```

## 8. 正式签名前置条件

公开分发前必须全部满足：

1. 确定 Windows `appId`、产品名、publisher subject 与品牌图标，后续保持稳定。
2. 取得组织代码签名证书或受支持的云签名服务，确认能同时签应用 exe 与 NSIS installer。
3. 签名凭据只放 GitHub protected environment/repository secrets；fork PR 与普通 PR 永远拿不到。
4. 签名 job 只允许受保护 canonical push 或人工 dispatch，经 environment approval 后运行；
   PR 始终构建清晰标记的 unsigned 验证包。
5. 配置可信时间戳服务，electron-builder 签名失败必须 fail-closed，禁止退回 unsigned 后继续发布。
6. 在上传前执行 `signtool verify /pa /all /v`，并重新计算最终已签名 installer 的 SHA-256。
7. 发布记录绑定 exact Git commit、Desktop semver、Actions run、证书 subject/serial 与哈希。
8. 真 Windows 10/11 干净机完成安装、升级、卸载与 SmartScreen 观察；签名能证明发布者身份，
   但新证书信誉仍可能需要时间积累。

正式签名 lane 尚未接入当前 workflow。在证书与 secrets 准备完成前，当前任务的完成定义是
“可重复生成并通过 Windows smoke 的 unsigned 内测 NSIS”，不是“可公开分发的正式安装包”。
