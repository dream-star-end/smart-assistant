import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useChatLiveContext, useChatLiveVersion } from "../../hooks/chatLiveContext";
import { useViewportClass } from "../../hooks/useMdViewport";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { Button, IconButton, Sheet, Spinner } from "../ui";
import { createRetryableLazy } from "../ui/retryableLazy";
import { deviceRequests, type DeviceRequest } from "./appDeviceRequests";
import type { Platform } from "./harmonyVideo";

const DeviceSimulator = createRetryableLazy(() =>
  import("./HarmonySimulator").then((m) => ({ default: m.DeviceSimulator })),
);

const platforms = { harmony: "鸿蒙", android: "安卓", ios: "iOS" } as const;
function buildBrief(platform: "harmony" | "android") {
  const name = platform === "harmony" ? "鸿蒙" : "Android";
  return `请识别本会话的 ${name} 项目，目标不明确时先询问我。用平台原生预览工具隔离构建，校验后在右侧提供本次构建的安装预览；不要用演示包或网页替代。`;
}
type Props = { onDraft?: (brief: string) => void; paneShown?: boolean };
type Projects = Partial<Record<Platform, DeviceRequest>>;

function useDeviceRequests() {
  const live = useChatLiveContext();
  const sid = live?.activeId;
  useChatLiveVersion(live?.source, !!sid && !live?.demo);
  const rows = sid && live && !live.demo ? live.source.getMessages(sid) : undefined;
  const [initial] = useState(() => ({ since: Date.now(), id: rows?.at(-1)?.id }));
  if (!sid || !live || !rows) return [];
  return deviceRequests(rows, initial, live.source.getSession?.(sid)?._streamingAssistant?.id);
}

function Preview({ onDraft, paneShown = false }: Props) {
  const [open, setOpen] = useState(false);
  const [platform, select] = useState<Platform>("harmony");
  const [projects, setProjects] = useState<Projects>({});
  const [active, setActive] = useState<DeviceRequest>();
  const [demoRequest, setDemoRequest] = useState<string>();
  const hints = useDeviceRequests();
  const seen = useRef(new Set<string>());
  const viewportClass = useViewportClass();

  useEffect(() => {
    const next = hints.filter((hint) => {
      const key = hint.id + ":" + hint.platform + ":" + (hint.projectDigest ?? "");
      if (seen.current.has(key)) return false;
      seen.current.add(key);
      // A CLI receipt and the assistant's final message can describe the same build.
      return !hint.projectDigest || projects[hint.platform]?.projectDigest !== hint.projectDigest;
    });
    const first = next[0];
    if (!first) return;
    if (first.projectDigest) {
      const updates = { ...projects };
      for (const hint of next) updates[hint.platform] = hint;
      setProjects(updates);
    }
    if (active) return;
    // A generic hint must never substitute a demo for an outstanding project.
    setDemoRequest(first.projectDigest || projects[first.platform] ? undefined : first.id);
    select(first.platform);
    setOpen(true);
  }, [hints, active, projects]);

  if (!open) return null;

  // Freeze both the digest and component identity for the life of the lease.
  // A rebuild can update either tab, but cannot interrupt the running device.
  const selected = active ?? projects[platform];
  const pending = active && projects[platform]?.projectDigest !== active.projectDigest;
  const close = () => {
    setOpen(false);
    setDemoRequest(undefined);
    setActive(undefined);
  };

  const inline = (viewportClass === "wide" || viewportClass === "expanded") && !paneShown;
  const content = (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
        <strong className="truncate text-meta font-semibold">应用开发预览</strong>
        <div className="flex shrink-0 items-center gap-1.5">
          <fieldset aria-label="预览平台" className="m-0 flex items-center gap-1 border-0 p-0">
            {(Object.keys(platforms) as Platform[]).map((id) => (
              <Button
                key={id}
                type="button"
                size="sm"
                aria-pressed={platform === id}
                variant={platform === id ? "primary" : "secondary"}
                onClick={() => {
                  if (platform === id) return;
                  setDemoRequest(undefined);
                  setActive(undefined);
                  select(id);
                }}
              >
                {platforms[id]}
                {projects[id] && <span aria-hidden className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-current" />}
              </Button>
            ))}
          </fieldset>
          <IconButton
            type="button"
            size="sm"
            aria-label="关闭应用开发预览"
            title="关闭预览"
            onClick={close}
          >
            <X size={15} strokeWidth={1.75} aria-hidden />
          </IconButton>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5">
        {pending && (
          <p className="text-meta text-muted" role="status">
            {platforms[platform]} 有新构建，释放当前实例后可确认安装。
          </p>
        )}
        {platform !== "ios" && (
          <div className="flex flex-wrap items-center gap-2 text-meta">
            <span>{selected?.projectDigest ? "当前项目测试包" : "内置演示包"}</span>
            {!active && onDraft && (
              <Button type="button" size="sm" variant="secondary" onClick={() => onDraft(buildBrief(platform))}>
                构建当前项目
              </Button>
            )}
            {!active && selected?.projectDigest && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => {
                  setProjects({ ...projects, [platform]: undefined });
                  setDemoRequest(undefined);
                }}
              >
                返回演示包
              </Button>
            )}
          </div>
        )}
        <section className="min-w-0" aria-label="运行状态">
          <LazyBoundary
            fallback={
              <div className="flex items-center justify-center gap-2 py-12 text-meta text-muted">
                <Spinner />
                <span>正在加载模拟器…</span>
              </div>
            }
          >
            <DeviceSimulator
              key={platform + ":" + (selected?.projectDigest ?? "")}
              platform={platform}
              embedded
              projectDigest={selected?.projectDigest}
              requestId={selected?.projectDigest ? undefined : demoRequest}
              onActive={(value) => {
                setActive(value ? selected ?? { platform, id: "" } : undefined);
                if (value) setDemoRequest(undefined);
              }}
            />
          </LazyBoundary>
        </section>
      </div>
    </div>
  );

  if (!inline) {
    return (
      <Sheet
        open
        onOpenChange={(next) => {
          if (!next) close();
        }}
        side={viewportClass === "compact" ? "bottom" : "right"}
        srTitle="应用开发预览"
        swipeToDismiss={false}
        className={
          viewportClass === "compact"
            ? "max-h-[85dvh] bg-surface p-0"
            : "w-96 max-w-full bg-surface p-0"
        }
      >
        <div className="flex min-h-0 flex-1 flex-col" data-testid="composer-app-preview-rail">
          {content}
        </div>
      </Sheet>
    );
  }

  return (
    <aside
      className="flex min-h-0 w-80 shrink-0 flex-col border-l border-border bg-surface xl:w-96"
      aria-label="应用开发右侧预览工作台"
      data-testid="composer-app-preview-rail"
    >
      {content}
    </aside>
  );
}

export function AppModePreviewRail(props: Props) {
  const live = useChatLiveContext();
  return <Preview key={live?.activeId ?? "draft"} {...props} />;
}
