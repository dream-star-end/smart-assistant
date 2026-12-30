import { ChevronRight, FolderOpen, Monitor } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { UseClientEnvResult } from "../../hooks/useClientEnv";
import type { DesktopReleaseLatest } from "../../lib/api";
import { resolveDesktopUpdateCapability, supportsDesktopComputerUse } from "../../lib/desktopClientEnv";
import { userFacingError } from "../../lib/userErrorView";
import { useDesktopPreferences } from "../../lib/desktopPreferences";
import { Alert, Badge, Button, SegmentedControl, Spinner, Switch, useToast } from "../ui";

const APPROVAL_OPTIONS = [
  { value: "default", label: "自动审批" },
  { value: "bypassPermissions", label: "完全允许" },
] as const;

function connectionStatus(phase: string, computerUse: boolean) {
  switch (phase) {
    case "ready": return { label: "已就绪", button: "暂停", action: "pause" } as const;
    case "paused": return { label: "已暂停", button: "启用这台电脑", action: "connect" } as const;
    case "revoked": return { label: "授权已撤销", button: "重新授权", action: "connect" } as const;
    case "pin-changed": return { label: "服务身份已变更", button: "重新绑定", action: "rebind" } as const;
    case "starting": return { label: "正在连接" };
    case "folder": return computerUse
      ? { label: "未启用", button: "启用这台电脑", action: "connect" } as const
      : { label: "等待添加文件夹" };
    case "limit": return { label: "已达绑定上限" };
    case "unavailable": return { label: "暂不可用" };
    default: return { label: "连接失败", button: "重试连接", action: "connect" } as const;
  }
}

function PreferenceRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
      <div className="min-w-0 flex-1 basis-44">
        <div className="text-body font-medium text-fg">{label}</div>
        {hint && <p className="mt-0.5 text-meta text-muted">{hint}</p>}
      </div>
      {children}
    </div>
  );
}

function DesktopAuthorizedFoldersSection({
  folders,
  phase,
  computerUse,
  signedIn,
  busy,
  canUseLocal,
  run,
}: {
  folders: Array<{ id: string; name: string; available: boolean }>;
  phase: string;
  computerUse: boolean;
  signedIn: boolean;
  busy: boolean;
  canUseLocal: boolean;
  run: ReturnType<typeof useDesktopPreferences>["run"];
}) {
  return (
    <div className="py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-body font-medium text-fg">已授权文件夹</h4>
        <Button size="sm" variant={phase === "folder" && !computerUse ? "primary" : "secondary"}
          disabled={busy || !canUseLocal} onClick={() => run("add-folder")}>
          添加文件夹
        </Button>
      </div>
      {folders.length > 0 && (
        <ul className="mt-2 divide-y divide-border" aria-label="已授权文件夹">
          {folders.map(folder => (
            <li key={folder.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1">
              <FolderOpen size={14} className="shrink-0 text-muted" aria-hidden />
              <span className="min-w-0 flex-1 basis-24 break-all text-body text-fg">{folder.name}</span>
              {!folder.available && (
                <>
                  <span className="text-caption text-warning">无法访问</span>
                  <Button size="sm" variant="secondary" disabled={busy || !canUseLocal}
                    aria-label={`重新定位 ${folder.name}`}
                    onClick={() => run({ type: "relocate-folder", id: folder.id })}>
                    重新定位
                  </Button>
                </>
              )}
              <Button size="sm" variant="ghost" disabled={busy || !signedIn}
                aria-label={`移除授权 ${folder.name}`}
                onClick={() => run({ type: "remove-folder", id: folder.id })}>
                移除授权
              </Button>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-1 text-meta text-muted">
        {folders.length ? "移除授权不会删除电脑上的文件。" : "添加后，从简才能在这些文件夹中工作。"}
      </p>
    </div>
  );
}

/** The native snapshot is authoritative. In particular, don't mark a permission
 * change as saved before its native confirmation has actually succeeded. */
export function DesktopPreferencesCard({
  env,
  release,
  activationBlocked,
}: {
  env: UseClientEnvResult;
  release: DesktopReleaseLatest | null;
  activationBlocked: boolean;
}) {
  const { state, busy, error, run } = useDesktopPreferences(true);
  const toast = useToast();
  const [diagCopied, setDiagCopied] = useState(false);
  const diagTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (diagTimerRef.current !== null) window.clearTimeout(diagTimerRef.current);
    };
  }, []);
  if (!state) {
    return error ? (
      <Alert tone="warning" action={<Button size="sm" disabled={busy} onClick={() => run("refresh")}>重试</Button>}>
        {userFacingError(error, "暂时无法更新本机设置，请刷新后确认。")}
      </Alert>
    ) : (
      <div className="flex items-center gap-2 text-meta text-muted"><Spinner size={14} />正在读取本机设置…</div>
    );
  }

  const computerUse = supportsDesktopComputerUse(env);
  const status = connectionStatus(state.phase, computerUse);
  const ready = state.signedIn && state.phase === "ready";
  const canManage = state.signedIn && !["pin-changed", "revoked", "limit", "starting", "unavailable"].includes(state.phase);
  // A server-side pause must not prevent the owner from reducing a saved local grant.
  const canUseLocal = canManage && !activationBlocked;
  const update = resolveDesktopUpdateCapability({ env, release, origin: location.origin });
  const automatic = state.permissionMode === "default";

  return (
    <div
      data-testid="desktop-preferences"
      aria-busy={busy}
      className="oc-surface-card min-w-0 divide-y divide-border rounded-2xl px-4 py-1.5 sm:px-5 max-sm:[&_button]:min-h-11 max-sm:[&_[role=switch]]:min-h-6"
    >
      <div className="space-y-2 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-xl">
              <Monitor size={16} aria-hidden />
            </span>
            <h3 className="text-section font-semibold text-fg">这台电脑</h3>
            <Badge tone={ready ? "success" : "neutral"} size="sm">
              {state.signedIn ? status.label : "未登录"}
            </Badge>
          </div>
          {state.signedIn && status.action && (
            <Button
              size="sm" variant={ready ? "secondary" : "primary"}
              disabled={busy || (!ready && activationBlocked && status.action !== "rebind")}
              onClick={() => run(status.action)}
            >
              {status.button}
            </Button>
          )}
        </div>
        {!state.signedIn && <p className="text-meta text-muted">请登录后管理本机文件夹与权限。</p>}
        {state.signedIn && computerUse && state.phase === "folder" && (
          <p className="text-meta text-muted">操作应用不必添加文件夹。首次操作应用和共享窗口截图前，都会请你确认。</p>
        )}
        {state.message && <p className="break-words text-meta text-muted">{state.message}</p>}
        {error && (
          <Alert tone="warning" action={<Button size="sm" disabled={busy} onClick={() => run("refresh")}>刷新</Button>}>
            {userFacingError(error, "暂时无法更新本机设置，请刷新后确认。")}
          </Alert>
        )}
      </div>

      <PreferenceRow
        label="本机操作审批"
        hint={
          automatic
            ? "日常操作自动通过，高风险操作在对话中向你确认。"
            : "允许从简在已授权范围内直接执行操作（含修改或删除文件等高风险操作，不再逐一询问）。"
        }
      >
        <SegmentedControl
          aria-label="本机操作审批"
          value={state.permissionMode}
          options={APPROVAL_OPTIONS}
          disabled={busy || !canManage || (automatic && activationBlocked)}
          onValueChange={mode => run(mode === "default" ? "automatic" : "full-access")}
        />
      </PreferenceRow>
      <PreferenceRow label="允许同账号跨设备访问" hint="开启后，在网页端或其他设备登录同一账号也能使用这台电脑。">
        <Switch
          aria-label="允许同账号跨设备访问"
          checked={state.remoteAccess}
          disabled={busy || !canManage || (!state.remoteAccess && activationBlocked)}
          onCheckedChange={on => run(on ? "remote-on" : "remote-off")}
        />
      </PreferenceRow>

      <DesktopAuthorizedFoldersSection
        folders={state.folders}
        phase={state.phase}
        computerUse={computerUse}
        signedIn={state.signedIn}
        busy={busy}
        canUseLocal={canUseLocal}
        run={run}
      />

      <div>
        <PreferenceRow label="开机自动启动">
          <Switch aria-label="开机自动启动" checked={state.autoLaunch} disabled={busy}
            onCheckedChange={on => run(on ? "autostart-on" : "autostart-off")} />
        </PreferenceRow>
        <PreferenceRow label="关闭窗口时最小化到托盘" hint="保持桌面版在线，方便从其他设备继续工作。">
          <Switch aria-label="关闭窗口时最小化到托盘" checked={state.closeToTray} disabled={busy}
            onCheckedChange={on => run(on ? "tray-on" : "tray-off")} />
        </PreferenceRow>
      </div>

      <PreferenceRow label={`桌面版 v${env.desktopVersion}`}
        hint={update.hasNewVersion ? `发现新版本 v${update.latestVersion}` : undefined}>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => run("update")}>
          {update.hasNewVersion ? "查看更新" : "检查更新"}
        </Button>
      </PreferenceRow>
      <details className="group py-3">
        <summary className="flex cursor-pointer list-none items-center gap-1 text-meta font-medium text-muted hover:text-fg [&::-webkit-details-marker]:hidden">
          <ChevronRight size={14} className="group-open:rotate-90" aria-hidden />
          服务器与诊断
        </summary>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 break-all text-meta text-muted">{location.host}</span>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => run("servers")}>管理服务器</Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              run("diagnostics");
              setDiagCopied(true);
              toast("已复制诊断信息", "success");
              if (diagTimerRef.current !== null) window.clearTimeout(diagTimerRef.current);
              diagTimerRef.current = window.setTimeout(() => setDiagCopied(false), 2000);
            }}
          >
            {diagCopied ? "已复制诊断信息" : "复制诊断信息"}
          </Button>
        </div>
      </details>
    </div>
  );
}
