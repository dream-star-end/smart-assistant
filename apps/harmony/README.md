# 从简 Clarvy HarmonyOS NEXT 原生客户端（`com.clarvy.harmony`）

面向从简（Clarvy）V5 平台的原生 HarmonyOS NEXT（ArkTS / ArkUI Stage 模型，API 12–20）手机客户端，零第三方 OHPM 依赖，直接兼容平台离线 CLT 编译与 HAP 结构校验。

## 目录结构

```text
apps/harmony/
├── build-profile.json5                  # compatibleSdkVersion 5.0.0(12) / targetSdkVersion 6.0.0(20)
├── hvigorfile.ts / oh-package.json5
├── AppScope/                            # com.clarvy.harmony 应用配置与品牌图标
└── entry/
    ├── build-profile.json5 / hvigorfile.ts / oh-package.json5
    └── src/main/
        ├── module.json5                 # 单 entry 手机模块，最小权限白名单（INTERNET / GET_NETWORK_INFO / VIBRATE）
        ├── resources/                   # 页面路由、色彩、文案与分层图标资源
        └── ets/
            ├── entryability/EntryAbility.ets
            ├── model/                   # Models.ets / MarkdownParser.ets
            ├── utils/                   # HumanCopy.ets（去工程化人话层） / Haptics.ets（微触感）
            ├── storage/ClarvyStore.ets  # Preferences 持久化与 500ms 防抖异步落盘
            ├── net/                     # ClarvyApiClient.ets / ChatStreamController.ets
            ├── theme/ThemePalette.ets   # 暖纸浅色 & 炭黑暗色设计系统 Token
            ├── components/              # LoginView / SidebarDrawer / ChatView / TasksView / WorkbenchView / SettingsView
            └── pages/Index.ets          # 主框架、系统栏深浅联动、键盘避让与 onBackPress 分层拦截
```

## 核心特性

- **原生鸿蒙适配**：沉浸式全屏与 `setWindowSystemBarProperties` 深浅色状态栏联动、`TYPE_KEYBOARD` 软键盘动态避让、核心面板全面采用 `.bindSheet` 半模态、`PanGesture` 双向跟手抽屉、`onBackPress()` 分层拦截、`EdgeEffect.Spring` 弹性回弹与 `@kit.SensorServiceKit` 微触感。
- **零闪烁流式对话**：基于 `@kit.NetworkKit` 直连 `/ws/user-chat-bridge`，50ms 节流合帧 + 稳定 `msg.id` 键与独立 `ChatMessageItem` 局部刷新 + 按 ID 缓存 Markdown 解析 + 智能滚底与「回到底部」按钮。
- **任务、提醒与场景化 ArkWeb 工作台**：自然频率 + 原生 `TimePicker` 定时提醒、待审批与任务看板、2 列中文场景卡片工作台主页并通过 `POST /api/auth/native/web-session` 注入免密 Cookie。

## 离线构建与结构校验

```bash
K="$(readlink -f /run/oc/platform/appkit-skills/current)/coding-suite/scripts/appkit"
OC_USER_ID=3 python3 -I -B "$K/native_preview.py" --platform harmony --root "$(pwd)/apps/harmony"
```

离线 CLT 产出未签名模拟器专用 HAP；真机安装与上架请在 DevEco Studio 中配置个人/企业调试或发布签名 Profile。
