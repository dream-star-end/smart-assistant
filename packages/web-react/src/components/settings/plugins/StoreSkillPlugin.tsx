import type { CodexNativeAction, CodexNativeDetail, CodexNativeSkill } from "@openclaude/protocol";
import { useNativeRead, type usePersonalCatalog } from "../../../hooks/useCodexNative";
import { codexNativeApi } from "../../../lib/api/codexNativeApi";
import { studioPluginLabels } from "../../../lib/studioPluginLabels";
import type { AuthSession } from "../../../lib/types";
import { Alert, Badge, Button, CopyChip, ListSkeleton, Switch } from "../../ui";
import { PluginStoreDetail } from "./PluginStoreDetail";
import { studioExamples } from "./StudioExamples";
import { attachedSkillCopy } from "./attachedSkillCopy";
import { type NativeStoreItem, installablePlugin } from "./nativeStoreItems";

type Changes = ReturnType<typeof usePersonalCatalog>["changes"];
type PackageAction = Exclude<CodexNativeAction["action"], "skill">;
const verbs = { install: "安装", update: "更新", uninstall: "卸载", enable: "启用", disable: "停用" };

function supported(detail: CodexNativeDetail) {
  return installablePlugin(detail.plugin);
}

// One review and one write path for the store's +, the detail CTA and My Plugins.
export function reviewStorePlugin(
  auth: AuthSession, item: NativeStoreItem, changes: Changes, action: PackageAction, detail?: CodexNativeDetail,
) {
  if (changes.busy) return;
  const expected = item.nativePlugin;
  void changes.review(item.key, async (signal) => {
    const fresh = detail ?? await codexNativeApi.read(auth, signal, "detail", expected.name);
    const p = fresh.plugin;
    if (p.name !== expected.name || p.source !== expected.source || p.installed !== expected.installed || p.enabled !== expected.enabled ||
        p.version !== expected.version || p.installedVersion !== expected.installedVersion ||
        !fresh.revision || (action === "install") === p.installed ||
        (action === "enable" && p.enabled) || (action === "disable" && !p.enabled) ||
        (action !== "uninstall" && action !== "disable" && !supported(fresh))) return null;
    const payload = { action, name: p.name, revision: fresh.revision, confirmed: true as const };
    if (action === "enable" || action === "disable") {
      return { action: payload };
    }
    const verb = verbs[action];
    const version = action === "uninstall" ? p.installedVersion : p.version;
    return {
      action: payload,
      options: {
        title: `确认${verb}「${item.label}」？`,
        danger: action === "uninstall",
        confirmText: `确认${verb}`,
        body: (
          <span className="break-words [overflow-wrap:anywhere]">
            {p.name}{version && ` · ${version}`}<br />
            {action === "uninstall" ? "将移除此插件及其附带的技能，不会撤销外部服务的授权。"
              : `含 ${fresh.skills.length} 项技能，下一轮对话起生效。${fresh.mcpServers.length > 0 || p.hasMcp ? "仅安装附带技能，不会启用该插件的独立 MCP 服务。" : ""}插件可能提供指令和可执行脚本，已安装版本可能自动同步。请只使用可信插件。`}
          </span>
        ),
      },
    };
  });
}

function Skills({ skills, changes, active, studioName }: {
  skills: CodexNativeSkill[]; changes: Changes; active: boolean; studioName?: string;
}) {
  return (
    <div className="divide-y divide-border">
      {skills.map((skill) => {
        const label = skill.enabled ? "停用" : "启用";
        const studio = studioName && skill.scope === "plugin" && skill.name === `${studioName}:index`
          ? studioPluginLabels.get(studioName) : undefined;
        const copy = studio ? [studio.title, studio.description]
          : skill.scope === "plugin" ? attachedSkillCopy.get(skill.name) : undefined;
        const [title, description] = copy ?? [skill.name, skill.description];
        const canCopy = active && skill.enabled;
        return (
          <div key={skill.id} className="flex items-start gap-3 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                {(copy || !canCopy) && (
                  <span className="text-body font-medium text-fg [overflow-wrap:anywhere]">{title}</span>
                )}
                {skill.explicitOnly && <Badge size="sm" tone="accent">需点名使用</Badge>}
                {canCopy && (
                  <CopyChip
                    value={`$${skill.name}`}
                    mono={!copy}
                    label={copy && <>复制指令<span className="sr-only">：{title}</span></>}
                  />
                )}
              </div>
              {description && (
                <p className="mt-1.5 text-body leading-relaxed text-muted [overflow-wrap:anywhere]">{description}</p>
              )}
            </div>
            {active && skill.toggleable && skill.scope === "plugin" && (
              <Switch
                aria-label={`${label} ${title}`}
                checked={skill.enabled}
                disabled={changes.busy}
                onCheckedChange={(enabled) => void changes.change(
                  { action: "skill", id: skill.id, enabled, confirmed: true },
                )}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export function StoreSkillPlugin({
  auth, item, changes, onBack, onAskInChat,
}: {
  auth: AuthSession;
  item: NativeStoreItem;
  changes: Changes;
  onBack: () => void;
  onAskInChat?: (text: string) => void;
}) {
  const result = useNativeRead(auth, "detail", changes.revision, true, item.nativePlugin.name);
  const detail = result.data?.plugin.source === item.nativePlugin.source && result.data?.plugin.name === item.nativePlugin.name
    ? result.data : undefined;
  const p = detail?.plugin ?? item.nativePlugin;
  const eligible = detail && supported(detail);
  const installed = p.installed;
  const enabled = installed && p.enabled;
  const studio = p.source === "clarvy-studio";
  const canTry = enabled && eligible && (!studio || (
    !changes.busy && p.studioReady === true && detail.skills.some(
      (s) => s.scope === "plugin" && s.name === `${p.name}:index` && s.enabled,
    )
  ));
  const hasUpdate = enabled && eligible && p.installedVersion && p.installedVersion !== p.version;
  const submit = (action: PackageAction) => {
    if (detail) reviewStorePlugin(auth, item, changes, action, detail);
  };
  const unavailable =
    result.error ||
    (detail && !eligible && !installed
      ? p.blocked ||
        (detail.mcpServers.length > 0
          ? `含独立 MCP 服务（${detail.mcpServers.join("、")}），需先确认连接方式和授权。`
          : "插件当前不可直接安装，请刷新列表。")
      : null);
  const message = changes.issue || unavailable || (result.data && !detail ? "目录已改变，请刷新后重试。" : null);
  return (
    <PluginStoreDetail
      slug={item.key}
      meta={item.meta}
      description={item.description || item.tagline}
      enableMarketplaceDisclosure={false}
      connected={installed}
      enabled={enabled}
      statusText={installed ? (enabled ? "已启用" : "已停用") : undefined}
      toggling={changes.busy || !detail}
      showEnableToggle={installed && (enabled || !!eligible)}
      onToggleEnabled={(next) => submit(next ? "enable" : "disable")}
      primaryActionLabel="安装插件"
      canConnect={!!eligible && !installed}
      onPrimaryAction={() => submit("install")}
      onAskInChat={canTry ? onAskInChat : undefined}
      studioExamples={studio && canTry ? studioExamples(p.name) : undefined}
      onBack={onBack}
      notice={message && (
        <Alert tone="warning" density="compact" action={
          <Button size="sm" disabled={changes.busy} onClick={changes.refresh}>刷新</Button>
        }>{message}</Alert>
      )}
      defaultManagementOpen
      managementHeading={detail ? `附带技能 · ${detail.skills.length}` : "附带技能"}
      managementContent={detail ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-auto text-meta text-muted">{installed ? p.installedVersion : p.version}</span>
            {hasUpdate && (
              <Button size="sm" disabled={changes.busy} onClick={() => submit("update")}>更新插件</Button>
            )}
            {installed && (
              <Button size="sm" disabled={changes.busy} onClick={() => submit("uninstall")}>卸载插件</Button>
            )}
          </div>
          {installed && !eligible && <p className="text-meta text-muted">此插件暂不支持重新安装，可停用或卸载。</p>}
          <Skills skills={detail.skills} changes={changes} active={enabled && !!eligible} studioName={studio ? p.name : undefined} />
        </div>
      ) : result.loading ? <ListSkeleton /> : null}
    />
  );
}
