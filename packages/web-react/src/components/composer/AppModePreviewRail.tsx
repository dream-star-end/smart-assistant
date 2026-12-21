import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useChatLiveContext, useChatLiveVersion } from "../../hooks/chatLiveContext";
import { useViewportClass } from "../../hooks/useMdViewport";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { Button, IconButton, Sheet, Spinner } from "../ui";
import { createRetryableLazy } from "../ui/retryableLazy";
import type { Platform } from "./harmonyVideo";

const DeviceSimulator = createRetryableLazy(() =>
  import("./HarmonySimulator").then((m) => ({ default: m.DeviceSimulator })),
);

const platforms = { harmony: "鸿蒙", android: "安卓", ios: "iOS" } as const;
const buildBrief =
  "请先识别本会话的 Android 项目，目标不明确时先询问我。使用平台 Android 预览工具隔离构建测试 APK，验签后在右侧提供本次构建的安装预览；不要用内置演示包替代。";
type Props = { onDraft?: (brief: string) => void; paneShown?: boolean };
type Request = { platform: Platform; id: string; projectDigest?: string };

// A new assistant row opens the preview rail on demand and can identify a build;
// it never conveys touch control or supplies a local path.
function useDeviceRequest(): Request | undefined {
  const live = useChatLiveContext();
  const sid = live?.activeId;
  useChatLiveVersion(live?.source, !!sid && !live?.demo);
  const rows = sid && live && !live.demo ? live.source.getMessages(sid) : undefined;
  const [initial] = useState(() => ({ since: Date.now(), id: rows?.at(-1)?.id }));
  if (!sid || !live || live.demo || !rows) return;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (!row || row.ts < initial.since || row.id === initial.id) break;
    if (row.role !== "assistant") continue;
    const match = /^【设备预览：(鸿蒙|Android|iOS)(?:#([a-f0-9]{64}))?】(?:\r?\n|$)/.exec(
      (row.text ?? "").slice(0, 96),
    );
    if (!match || (match[2] && match[1] !== "Android")) return;
    if (!match[0].endsWith("\n") && live.source.getSession?.(sid)?._streamingAssistant?.id === row.id) return;
    return {
      platform: match[1] === "鸿蒙" ? "harmony" : (match[1].toLowerCase() as Platform),
      id: row.id,
      projectDigest: match[2],
    };
  }
}

function Preview({ onDraft, paneShown = false }: Props) {
  const [open, setOpen] = useState(false);
  const [platform, select] = useState<Platform>("harmony");
  const [active, setActive] = useState(false);
  const [request, setRequest] = useState<Request>();
  // Keep the artifact mounted after the one-shot request is consumed.
  const [project, setProject] = useState<Request>();
  const [pending, setPending] = useState<Request>();
  const hint = useDeviceRequest();
  const hintId = hint?.id;
  const hintPlatform = hint?.platform;
  const hintDigest = hint?.projectDigest;
  const seen = useRef(new Set<string>());
  const viewportClass = useViewportClass();

  function show(h: Request) {
    if (h.projectDigest) {
      setProject(h);
      setPending(undefined);
    }
    select(h.platform);
    setRequest(h);
    setOpen(true);
  }

  useEffect(() => {
    if (!hintId || !hintPlatform || seen.current.has(hintId)) return;
    seen.current.add(hintId);
    const next: Request = { id: hintId, platform: hintPlatform, projectDigest: hintDigest };
    if (active) {
      if (hintDigest) setPending(next);
      return;
    }
    // A generic Android hint must not silently replace a selected project with the demo.
    if (hintPlatform === "android" && project && !hintDigest) {
      setOpen(true);
      return;
    }
    if (hintDigest) {
      setProject(next);
      setPending(undefined);
    }
    select(hintPlatform);
    setRequest(next);
    setOpen(true);
  }, [hintId, hintPlatform, hintDigest, active, project]);

  if (!open) return null;

  const selected = platform === "android" ? project : undefined;
  const close = () => {
    setOpen(false);
    setRequest(undefined);
    setActive(false);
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
                  setRequest(undefined);
                  setActive(false);
                  select(id);
                }}
              >
                {platforms[id]}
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
        {pending &&
          (active ? (
            <p className="text-meta text-muted" role="status">
              Android 有新构建，释放当前实例后可查看。
            </p>
          ) : (
            <Button type="button" variant="secondary" onClick={() => show(pending)}>
              查看新的 Android 构建
            </Button>
          ))}
        {platform === "android" && (
          <div className="flex flex-wrap items-center gap-2 text-meta">
            <span>{selected ? "当前项目测试包" : "内置演示包"}</span>
            {!active && onDraft && (
              <Button type="button" size="sm" variant="secondary" onClick={() => onDraft(buildBrief)}>
                构建当前项目
              </Button>
            )}
            {!active && selected && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => {
                  setProject(undefined);
                  setRequest(undefined);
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
              key={platform + ":" + (selected?.id ?? "")}
              platform={platform}
              embedded
              projectDigest={selected?.projectDigest}
              requestId={request?.id}
              onActive={(value) => {
                setActive(value);
                if (value) setRequest(undefined);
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
