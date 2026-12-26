import type {
  CodexNativeConnections,
  CodexNativeDetail,
  CodexNativePlugin,
  CodexNativeSkill,
} from "@openclaude/protocol";
import { ChevronRight, Link2, Package, SearchX } from "lucide-react";
import { cn } from "../../lib/utils";
import { Alert, Badge, Button, Card, CopyChip, EmptyState, Switch, cardVariants } from "../ui";
import type { useNativeChanges } from "./useCodexNative";

type Actions = Pick<ReturnType<typeof useNativeChanges>, "busy" | "change">;
type Navigation = {
  onPlatformSearch: (name: string) => void;
  onManageMcp: () => void;
};

const scopes: Record<CodexNativeSkill["scope"], string> = {
  user: "个人",
  system: "系统",
  admin: "管理员",
  repo: "项目",
  plugin: "插件",
};

function packageState(p: CodexNativePlugin) {
  if (p.installed) return p.enabled ? "已启用" : "已停用";
  return p.blocked ? "暂不可安装" : "未安装";
}

export function CatalogCard({ item, onOpen }: { item: CodexNativePlugin; onOpen: () => void }) {
  const types = [item.hasSkills && "技能", item.hasApps && "App", item.hasMcp && "MCP"];
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        cardVariants({ interactive: true, padding: "md" }),
        "flex h-full min-w-0 flex-col gap-2.5 text-left",
      )}
    >
      <span className="flex w-full items-center gap-2">
        <Package className="shrink-0 text-muted" size={16} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-section font-semibold text-fg">
          {item.title || item.name}
        </span>
        <Badge size="sm" tone={item.installed && item.enabled ? "success" : "neutral"}>
          {packageState(item)}
        </Badge>
      </span>
      <span className="line-clamp-2 break-words text-body text-muted [overflow-wrap:anywhere]">
        {item.description || item.name}
      </span>
      <span className="mt-auto flex w-full items-center gap-2 text-caption text-muted">
        <span className="min-w-0 flex-1 truncate">{types.filter(Boolean).join(" · ")}</span>
        <ChevronRight size={14} aria-hidden="true" />
      </span>
    </button>
  );
}

export function SkillList({
  skills,
  active = true,
  busy,
  change,
}: Actions & { skills: CodexNativeSkill[]; active?: boolean }) {
  if (!skills.length) return <EmptyState icon={SearchX} title="没有找到技能" />;
  return (
    <Card className="divide-y divide-border">
      {skills.map((skill) => {
        const label = skill.enabled ? "停用" : "启用";
        const writable = active && skill.toggleable && skill.scope !== "system";
        return (
          <div key={skill.id} className="flex items-start gap-3 p-3.5">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                {active && skill.enabled ? (
                  <CopyChip value={`$${skill.name}`} />
                ) : (
                  <span className="break-all text-body font-medium text-fg">{skill.name}</span>
                )}
                {skill.scope !== "plugin" && <Badge size="sm">{scopes[skill.scope]}</Badge>}
                {skill.explicitOnly && <Badge size="sm" tone="accent">需点名使用</Badge>}
              </div>
              {skill.description && (
                <p className="mt-1.5 text-body leading-relaxed text-muted [overflow-wrap:anywhere]">
                  {skill.description}
                </p>
              )}
            </div>
            {writable ? (
              <Switch
                aria-label={`${label} ${skill.name}`}
                checked={skill.enabled}
                disabled={busy}
                onCheckedChange={(enabled) => void change(
                  { action: "skill", id: skill.id, enabled, confirmed: true },
                  {
                    title: `${label}此技能？`,
                    body: <span className="break-all">将为本地 Codex {label}「{skill.name}」。启停状态会保留，不会修改从简技能。</span>,
                    confirmText: `确认${label}`,
                  },
                )}
              />
            ) : active ? (
              <span className="shrink-0 text-caption text-muted">{skill.enabled ? "已启用" : "已停用"}</span>
            ) : null}
          </div>
        );
      })}
    </Card>
  );
}

export function PluginDetail({
  detail, busy, change, onPlatformSearch, onManageMcp,
}: Actions & Navigation & { detail: CodexNativeDetail }) {
  const { plugin, skills, apps, mcpServers, revision } = detail;
  const { name, title, installed, enabled, blocked, version, installedVersion } = plugin;
  const hasUpdate = installed && installedVersion && version && installedVersion !== version;
  const label = title || name;
  const submit = (action: "install" | "update" | "uninstall" | "enable" | "disable") => {
    const verb = { install: "安装", update: "更新", uninstall: "卸载", enable: "启用", disable: "停用" }[action];
    void change({ action, name, revision, confirmed: true }, {
      title: `确认${verb}插件？`,
      confirmText: `确认${verb}`,
      danger: action === "uninstall",
      body: (
        <span className="break-all">
          {name} · {action === "uninstall" ? installedVersion || version : version}
          <br />
          {action === "disable" ? "下一轮本地 Codex 对话不再加载该插件。保留安装和技能设置，不会撤销外部账号授权。"
          : action === "uninstall"
            ? "此插件和附带技能将从本地 Codex 移除。第三方服务的授权需另行撤销。"
            : `将在本账号的本地 Codex ${verb}该插件，包含 ${skills.length} 项技能。插件可能提供工作指引和可执行脚本，Codex 也可能自动同步已装版本。请只选择可信内容。这不会代你授权外部账号。`}
        </span>
      ),
    });
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 break-all text-title font-semibold text-fg">{label}</h3>
        <Badge size="sm">{packageState(plugin)}</Badge>
        <span className="break-all text-meta text-muted">
          {name} · {installed ? `本地 ${installedVersion || "版本未知"}` : `目录 ${version || "版本未知"}`}
          {hasUpdate && ` → ${version}`}
        </span>
      </div>
      {plugin.description && <p className="text-body text-muted [overflow-wrap:anywhere]">{plugin.description}</p>}
      {blocked && <Alert density="compact" tone="warning">{blocked}</Alert>}
      <div className="flex flex-wrap gap-2 empty:hidden">
        {!blocked && (!installed || (enabled && hasUpdate)) && (
          <Button variant="primary" size="sm" disabled={busy} onClick={() => submit(installed ? "update" : "install")}>
            {installed ? "更新插件" : "安装插件"}
          </Button>
        )}
        {installed && (enabled || !blocked) && (
          <Button size="sm" disabled={busy} onClick={() => submit(enabled ? "disable" : "enable")}>
            {enabled ? "停用插件" : "启用插件"}
          </Button>
        )}
        {installed && (
          <Button size="sm" disabled={busy} onClick={() => submit("uninstall")}>卸载插件</Button>
        )}
      </div>
      {(plugin.hasApps || plugin.hasMcp) && (
        <Card tone="sunken" padding="sm" className="space-y-2 text-body text-muted">
          <p className="[overflow-wrap:anywhere]">
            {apps.length > 0 && <span className="block">App：{apps.join("、")}</span>}
            {mcpServers.length > 0 && <span className="block">MCP：{mcpServers.join("、")}</span>}
            插件声明了外部工具，是否可用取决于账号授权和设备环境。从简连接器单独管理。
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => onPlatformSearch(label)} disabled={busy}>查找从简连接器</Button>
            {plugin.hasMcp && <Button size="sm" onClick={onManageMcp} disabled={busy}>管理从简 MCP</Button>}
          </div>
        </Card>
      )}
      {skills.length > 0 ? (
        <>
          <h4 className="text-section font-semibold">附带技能 · {skills.length}</h4>
          {installed && enabled && (
            <p className="text-meta text-muted">点击名称复制点名指令，在本地 Codex 对话中使用。变更后请在下一轮核对。</p>
          )}
          <SkillList skills={skills} active={installed && enabled} busy={busy} change={change} />
        </>
      ) : <p className="text-body text-muted">详情中没有可列出的技能。</p>}
    </div>
  );
}

export function Connections({
  data, onManageMcp, onPlatformSearch,
}: Navigation & { data: CodexNativeConnections }) {
  return (
    <div className="space-y-4">
      <Alert density="compact" tone="info" title={data.remote === "unavailable" ? "官方远程目录未接通" : "官方远程目录尚未核实"}>
        {data.message}
      </Alert>
      <Card padding="md" className="space-y-3">
        <h3 className="text-section font-semibold">本地 Codex 连接状态</h3>
        <p className="text-body text-muted">
          原生 MCP 工具：{data.toolCount === null ? "暂无法核实" : `${data.toolCount} 个`}。
          可用性以实际会话和账号授权为准。
        </p>
        {data.apps.length ? data.apps.map((app) => (
          <div key={app.name} className="flex items-center gap-2 border-t border-border pt-3 text-body">
            <span className="min-w-0 flex-1 break-all">{app.name}</span>
            <Badge size="sm">{!app.enabled ? "已停用" : app.callable ? "可调用" : "已启用，暂不可调用"}</Badge>
          </div>
        )) : <p className="text-body text-muted">没有可显示的原生 App 状态，不能据此判断官方账号是否已连接。</p>}
      </Card>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={onManageMcp}><Link2 size={14} />管理从简 MCP</Button>
        <Button size="sm" onClick={() => onPlatformSearch("")}>浏览从简连接器</Button>
      </div>
    </div>
  );
}
