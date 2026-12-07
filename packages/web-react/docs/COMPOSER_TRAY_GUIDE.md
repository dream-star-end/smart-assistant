# 输入框上方通用信息托盘（Composer Tray）接入指南

> 关联改动：`OCV5-1044`（提交 `caa5dd7a6`）
> 核心代码：
> - 协议与排序：`packages/web-react/src/components/chat/composerTray.ts`
> - 渲染组件：`packages/web-react/src/components/chat/ComposerTrayBar.tsx`
> - 会话级功能 Provider：`packages/web-react/src/components/chat/composerTrayProviders.tsx`
> - 主聊接线点：`packages/web-react/src/components/chat/AppChatComposerSection.tsx`
> - 输入舱集成：`packages/web-react/src/components/Composer.tsx`

## 1. 设计定位与铁律

输入框上方托盘是**通用额外信息展示栏**，不是硬编码的“运行中进度条”：

1. **零占位隐藏**：没有任何激活条目时，`ComposerTrayBar` 返回 `null`，整栏零高度、零边框占位。
2. **功能自声明**：由各个已开启的功能自己决定“要不要显示、显示什么、有哪些动作与退出入口”；`Composer` 本身只负责合并与渲染。
3. **禁止复读普通运行态**：普通的“工作中 / 正在思考 / 正在执行步骤 / 耗时”已由上方消息流过程卡片承担，**禁止再把普通发送/运行态塞回托盘**（运行中打字排队时的停止控制已在底栏由 `composer-inline-stop-btn` 独立承接）。
4. **多条自动收折**：`ComposerTrayBar` 默认 `maxVisible = 1`——按 `priority` 降序只展示主行，其余条目收折进右侧 `+N` 胶囊（`data-testid="composer-tray-overflow-toggle"`），点击可就地展开/收起，防止移动端撑爆视口。
5. **零学习成本（OCV5-841）**：禁止在托盘渲染 `PROMPT_TOO_LONG`、`checkpoint_reset` 或催促用户手动 `/compact` 的高水位横幅；上下文相关仅允许在系统**正在自动整理**时展示临时提示。

---

## 2. 协议速查

### 2.1 `ComposerTrayItem` 字段

定义于 `packages/web-react/src/components/chat/composerTray.ts`：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | `string` | 是 | 唯一标识；用于稳定排序、React key 与去重（**同 `id` 后写入覆盖先写入**）。 |
| `priority` | `number` | 是 | 排序权重，数值越大越靠前；推荐基于 `COMPOSER_TRAY_PRIORITY` 做小幅偏移。 |
| `tone` | `"neutral" \| "accent" \| "info" \| "warning" \| "danger"` | 否 | 语义色调，默认 `"neutral"`；自动映射 Clarvy Atelier Token，禁止写硬编码颜色。 |
| `icon` | `ReactNode` | 否 | 左侧前导图标（建议 `lucide-react` 或 `AtelierIcons`，`size={13}`、`strokeWidth={1.75}`、`aria-hidden`）。 |
| `label` | `string` | 是 | 主标签，单行截断（尽量 2–8 字）。 |
| `detail` | `string` | 否 | 副文案，位于 `·` 之后，空间不足时优先截断（`shrink-[2]`）。 |
| `ariaLabel` | `string` | 否 | 无障碍名称，省略时使用文案内容。 |
| `title` | `string` | 否 | 悬停完整文案，省略时自动拼为 `${label} · ${detail}` 或 `label`。 |
| `onClick` | `() => void` | 否 | 点击主区域回调（设置后主区域渲染为 `<button>`，如打开详情弹窗/抽屉）。 |
| `action` | `ComposerTrayAction` | 否 | 右侧主操作胶囊按钮：`{ label, onClick, ariaLabel?, title?, disabled?, testId? }`。 |
| `onDismiss` | `() => void` | 否 | 右侧 `×` 关闭/退出回调（运行中不可中断的功能请省略此项防误关）。 |
| `dismissLabel` | `string` | 否 | 关闭按钮 `aria-label` / `title`，默认 `关闭 ${label}`。 |
| `testId` | `string` | 否 | 自定义 `data-testid`，默认 `composer-tray-item-${id}`。 |
| `render` | `() => ReactNode` | 否 | **逃生口**：返回非空节点时替代左侧结构化主区域；常规功能请勿使用。 |

### 2.2 优先级阶梯与现有占坑表

`COMPOSER_TRAY_PRIORITY` 提供四档基准权重，新增功能请在对应档位内微调，避免随意写超大数字抢占系统告警：

| 档位常量 | 数值 | 语义 | 当前已占用 `id` 与实际权重 |
|---|---:|---|---|
| `ALERT` | `90` | 系统即时提示/告警 | `context-compacting` (`90`, 仅自动整理中出现) |
| `ACTIVE_MODE` | `60` | 显式开启的功能模式 | `swarm-mode` 运行中 (`70`) / 空闲 (`60`)<br>`collab-mode` 团队/顾问 (`58`)<br>`website-mode` 网站构建 (`55`, `Composer` 内置) |
| `GOAL` | `40` | 会话级目标 | `goal` (`40`, `Composer` 内置) |
| `CONTEXT` | `20` | 外部上下文绑定 | `project` (`25`, `Composer` 内置)<br>`repo` (`20`, `Composer` 内置) |

> 排序规则（`resolveComposerTrayItems`）：先自动过滤 `null / undefined / false`，再按 `id` 去重（**后注册覆盖先注册**，且保留原位置顺序值），最后按 `priority` 降序稳定排序（同权重按先注册顺序）。

---

## 3. 接入示例

### 方式 A（推荐）：在主聊会话级 Provider 注册新功能

绝大多数全站聊天功能（例如新增一个「文献精读模式」或「代码审查模式」）应把条目构造写成纯函数，集中挂入 `composerTrayProviders.tsx`，方便单元测试并与 `Composer` 解耦。

#### 第 1 步：在 `composerTrayProviders.tsx` 编写纯函数 Provider

```tsx
// packages/web-react/src/components/chat/composerTrayProviders.tsx
import { BookOpen } from "lucide-react";
import { COMPOSER_TRAY_PRIORITY, type ComposerTrayItem } from "./composerTray";

export type LitModeTrayInput = {
  litMode: boolean;
  /** 可选：当前已挂载的文献数量 */
  litPaperCount?: number;
  onOpenLitDrawer?: () => void;
  onExitLitMode?: () => void;
};

/**
 * 文献精读模式托盘 Provider：
 * - 未开启返回 null（托盘零占位）；
 * - 开启时展示篇数摘要、右侧「文献库」快捷按钮与退出按钮。
 */
export function buildLitModeTrayItem(input: LitModeTrayInput): ComposerTrayItem | null {
  if (!input.litMode) return null;

  const count = input.litPaperCount ?? 0;
  return {
    id: "lit-mode",
    priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 3, // 57：位于蜂群/团队之后、网站构建之前
    tone: "info",
    icon: <BookOpen size={13} strokeWidth={1.75} aria-hidden />,
    label: "文献精读模式",
    detail: count > 0 ? `已关联 ${count} 篇文献` : "自动核验引用与出处",
    action: input.onOpenLitDrawer
      ? {
          label: "文献库",
          onClick: input.onOpenLitDrawer,
          testId: "composer-tray-lit-drawer-btn",
        }
      : undefined,
    onDismiss: input.onExitLitMode,
    dismissLabel: "关闭文献精读模式",
  };
}
```

#### 第 2 步：在 `buildAppChatTrayItems` 汇总注册

```tsx
// packages/web-react/src/components/chat/composerTrayProviders.tsx
export type AppChatTrayInput = SwarmTrayInput &
  CollabTrayInput &
  ContextCareTrayInput &
  LitModeTrayInput & {
    sending?: boolean;
  };

export function buildAppChatTrayItems(input: AppChatTrayInput): ComposerTrayItem[] {
  void input.sending;
  return resolveComposerTrayItems([
    buildContextCareTrayItem(input),
    buildSwarmTrayItem(input),
    buildCollabTrayItem(input),
    buildLitModeTrayItem(input),
  ]);
}
```

#### 第 3 步：在 `AppChatComposerSection.tsx` 传入状态与回调

```tsx
// packages/web-react/src/components/chat/AppChatComposerSection.tsx
const trayItems = useMemo(
  () =>
    buildAppChatTrayItems({
      // ...已有字段（swarm / collab / contextCompactBusy）
      litMode: props.litMode,
      litPaperCount: props.litPaperCount,
      onOpenLitDrawer: props.onOpenLitDrawer,
      onExitLitMode: () => props.setLitMode(false),
    }),
  [
    // ...已有依赖
    props.litMode,
    props.litPaperCount,
    props.onOpenLitDrawer,
    props.setLitMode,
  ],
);

return <Composer {...otherProps} trayItems={trayItems} />;
```

#### 第 4 步：在 `composerTrayProviders.test.tsx` 补齐单测

```tsx
// packages/web-react/src/components/chat/composerTrayProviders.test.tsx
it("lit-mode 未开启时不产出条目，开启后输出结构化动作与退出回调", () => {
  expect(buildLitModeTrayItem({ litMode: false })).toBeNull();

  const onOpenLitDrawer = vi.fn();
  const onExitLitMode = vi.fn();
  const item = buildLitModeTrayItem({
    litMode: true,
    litPaperCount: 4,
    onOpenLitDrawer,
    onExitLitMode,
  });

  expect(item).toMatchObject({
    id: "lit-mode",
    tone: "info",
    label: "文献精读模式",
    detail: "已关联 4 篇文献",
    dismissLabel: "关闭文献精读模式",
  });
  item?.action?.onClick();
  item?.onDismiss?.();
  expect(onOpenLitDrawer).toHaveBeenCalledTimes(1);
  expect(onExitLitMode).toHaveBeenCalledTimes(1);
});
```

---

### 方式 B：独立页面 / 自定义场景直接传 `trayItems`

如果某个二级页面或专用工作台直接复用 `<Composer />`（不走 `AppChatComposerSection`），可以直接构造数组传给 `trayItems`；数组允许包含 `null` / `undefined` / `false`，组件内部会自动过滤与排序：

```tsx
import { Sparkles } from "lucide-react";
import { useMemo } from "react";
import { Composer } from "./Composer";
import { COMPOSER_TRAY_PRIORITY, type ComposerTrayItem } from "./chat/composerTray";

export function CustomStudioComposer({
  previewDirty,
  isPublishing,
  onOpenPreview,
  onResetDraft,
}: {
  previewDirty: boolean;
  isPublishing: boolean;
  onOpenPreview: () => void;
  onResetDraft: () => void;
}) {
  const trayItems = useMemo<(ComposerTrayItem | false)[]>(
    () => [
      previewDirty && {
        id: "studio-unsaved-preview",
        priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE,
        tone: isPublishing ? "accent" : "warning",
        icon: <Sparkles size={13} strokeWidth={1.75} aria-hidden />,
        label: isPublishing ? "正在发布站点变更" : "有未发布的草稿改动",
        detail: isPublishing ? "发布完成后自动刷新链接" : "可先预览效果再发布",
        action: {
          label: "打开预览",
          onClick: onOpenPreview,
          disabled: isPublishing,
        },
        // 发布进行中不提供关闭入口，防止误触
        onDismiss: isPublishing ? undefined : onResetDraft,
        dismissLabel: "放弃未发布草稿",
      },
    ],
    [previewDirty, isPublishing, onOpenPreview, onResetDraft],
  );

  return <Composer onSend={/* ... */} trayItems={trayItems} />;
}
```

---

### 方式 C：覆盖 `Composer` 内置条目

`Composer` 内部调用 `resolveComposerTrayItems(builtinTrayItems, trayItems)`，因此外部传入的条目在 `id` 相同的情况下会**覆盖**内置条目（`website-mode`、`goal`、`project`、`repo`）：

```tsx
// 例如在特定页面自定义网站构建模式的文案与快捷动作
const customWebsiteTray: ComposerTrayItem = {
  id: "website-mode",
  priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 5,
  tone: "info",
  label: "站点模板构建",
  detail: "已绑定落地页规范",
  action: { label: "切换模板", onClick: openTemplatePicker },
  onDismiss: exitWebsiteMode,
};

<Composer {...props} websiteMode trayItems={[customWebsiteTray]} />;
```

---

### 方式 D：使用 `render` 逃生口（仅限复合胶囊）

当某项上下文已有成熟独立组件（如 `RepoPill`、`projectSlot`），且需要复用其内部弹出交互时，可使用 `render` 逃生口；但仍需提供 `id`、`priority` 与 `label`（用于无障碍回退与调试可读性）：

```tsx
const customContextItem: ComposerTrayItem = {
  id: "dataset-binding",
  priority: COMPOSER_TRAY_PRIORITY.CONTEXT - 2,
  label: "数据集",
  render: () => (
    <span className="inline-flex min-w-0 max-w-full items-center">
      <DatasetPill dataset={activeDataset} onClick={openDatasetPicker} compact />
    </span>
  ),
};
```

> 注意：`render` 只替代左侧主体区域；如果同时声明了 `action` 或 `onDismiss`，右侧控件区与第一行的 `+N` 折叠开关仍由 `ComposerTrayBar` 统一渲染，请避免在 `render` 内再重复绘制关闭按钮。

---

## 4. 视觉、无障碍与验证清单

接入新托盘条目后，提交前请逐项核对：

- **样式与 Token**：仅使用 `tone`（`neutral` / `accent` / `info` / `warning` / `danger`），禁止在自定义内容里写硬编码 hex 或私设 `z-index`；文字保持单行简短，超长由 `truncate` 自动省略。
- **移动端适配**：`ComposerTrayBar` 已对 `[@media(hover:none)]` 内置触控高度（主行 `min-h-10`、按钮 `min-h-9` / `size-9`），常规结构化条目开箱满足触控友好；若用 `render` 逃生口，确保内部元素 `min-w-0 max-w-full` 不撑破 375px 宽屏。
- **行为克制**：未激活必须返回 `null`；不要把普通运行状态、耗时或手动 `/compact` 提示放进托盘；进行中的不可逆任务隐藏 `onDismiss`。
- **本地必跑验证**：
  ```bash
  npx vitest run \
    packages/web-react/src/components/chat/ComposerTrayBar.test.tsx \
    packages/web-react/src/components/chat/composerTrayProviders.test.tsx \
    packages/web-react/src/components/Composer.test.tsx
  npm run check:ui-gates
  ```
