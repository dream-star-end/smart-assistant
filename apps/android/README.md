# 从简 Clarvy Android 原生客户端（`com.clarvy.android`）

面向从简（Clarvy）V5 平台的纯原生 Android 客户端（Java 8 + Android Platform API 24–35，零第三方依赖），支持平台离线构建器一键编译并验签生成测试 APK。

## 目录结构

```text
apps/android/
├── AndroidManifest.xml                  # com.clarvy.android，minSdk 24 / targetSdk 35，Edge-to-Edge & uiMode
├── res/                                 # 品牌矢量图标、22 枚原生矢量图标、主题样式与中文文案
└── src/com/clarvy/android/
    ├── MainActivity.java                # 单 Activity 主框架、Edge-to-Edge Insets、左边缘抽屉与 4-Tab 导航
    ├── model/                           # Models（全量业务模型）与 HumanCopy（去工程化人话文案层）
    ├── storage/ClarvyStore.java         # 凭据存储与独立文件异步防抖消息缓存
    ├── net/                             # ClarvyApiClient / ClarvyWebSocket (RFC 6455) / ChatStreamController / MarkdownParser
    └── ui/                              # ThemePalette / LoginView / DrawerController / ChatScreen / TasksScreen / WorkbenchScreen / SettingsScreen
```

## 核心特性

- **极简认证与多节点**：默认账密极简登录，切换服务与访问令牌收进底部半模态；支持 `X-OpenClaude-Client-Mode: native` + 401 Single-Flight 令牌轮换刷新。
- **实时流式对话**：纯 Java RFC 6455 WebSocket 直连 `/ws/user-chat-bridge`，50ms 节流合帧 + 原地气泡增量更新 + `LruCache` Markdown 缓存 + 中性克制工具胶囊 + 交互选项/审批卡 + 附件原始二进制上传。
- **原生体验**：API 24–35 Edge-to-Edge 与软键盘动态避让、`uiMode` 切暗色不断流、跟手双向侧滑抽屉、下滑收键盘、双击返回防误退、全局可开关微触感。
- **任务、提醒与免登工作台**：自然频率 + 原生 `TimePickerDialog` 定时提醒、原生待审批与任务看板、基于 `POST /api/auth/native/web-session` 的免密内嵌 WebView 工作台。

## 离线构建与验签

> 本目录保持纯 Java 工程结构（根目录不放置 `settings.gradle`），直接兼容平台离线构建器：

```bash
K="$(readlink -f /run/oc/platform/appkit-skills/current)/coding-suite/scripts/appkit"
OC_USER_ID=3 python3 -I -B "$K/native_preview.py" --platform android --root "$(pwd)/apps/android"
```

离线构建产物使用一次性测试证书完成 v2/v3 签名，仅供隔离模拟器与开发测试；正式发布请使用自有发布密钥签名。
