import { Download, FileText, FolderOpen, X } from "lucide-react";
import { PROJECT_INSTRUCTIONS_MAX_CHARS as INSTRUCTIONS_MAX } from "@openclaude/protocol/taskboardTypes";
import { useEffect, useId, useRef, useState } from "react";
import { useClientEnv } from "../hooks/useClientEnv";
import { useDesktopRelease } from "../hooks/useDesktopRelease";
import { isRunningInDesktopApp, resolveDesktopDownloadPage, resolveVisitorDownloads, supportsFolderProjects } from "../lib/desktopClientEnv";
import { PROJECT_COLORS } from "../lib/projectColors";
import { cn } from "../lib/utils";
import { Button, Field, IconButton, Input, Modal, SegmentedControl, Textarea, useToast } from "./ui";

const NAME_MAX = 60;
const FILES_MAX = 20;
/** 本机文件夹项目名称留空时的占位名；选好文件夹后改成文件夹名。 */
export const LOCAL_FOLDER_PLACEHOLDER_NAME = "本机项目";

export interface CreateProjectSubmit {
  name: string;
  instructions: string;
  color: string | null;
  files: File[];
  /** 桌面版：创建后弹出系统选择框关联本机文件夹；nameFromFolder = 名称留空，用文件夹名回填。 */
  localFolder?: { nameFromFolder: boolean };
}

type WorkLocation = "cloud" | "local";

/** 拖入条目里的文件夹名（浏览器把文件夹也当成「文件」交出来，上传时才失败）。 */
function droppedFolderNames(items: DataTransferItemList | undefined): Set<string> {
  const names = new Set<string>();
  for (const item of Array.from(items ?? [])) {
    const entry = item.kind === "file" ? item.webkitGetAsEntry?.() : null;
    if (entry?.isDirectory) names.add(entry.name);
  }
  return names;
}

/**
 * 一步新建项目:名称、项目指令、颜色、文件在同一个对话框里填完。
 * `fromSessionTitle` 有值时是「从此会话创建项目」:名称预填会话标题,创建后该会话移进新项目。
 * 真正的创建/上传/移动由调用方完成;这里只收集输入、展示进度与错误。
 */
export function CreateProjectDialog({
  open,
  onOpenChange,
  fromSessionTitle,
  initialName,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  fromSessionTitle?: string | null;
  /** Prefilled name for a plain new project (Ctrl/⌘K 「新建项目「…」」). */
  initialName?: string | null;
  onSubmit: (input: CreateProjectSubmit) => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [color, setColor] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [saving, setSaving] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [location, setLocation] = useState<WorkLocation>("cloud");
  const [webFolderDropHint, setWebFolderDropHint] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const fileInputId = useId();
  const toast = useToast();
  const env = useClientEnv();
  // 本机文件夹只在桌面版提供；「从此会话创建」沿用云端项目。
  const folderFirst = supportsFolderProjects() && fromSessionTitle == null;
  const canUseLocalFolder = isRunningInDesktopApp() && fromSessionTitle == null && !folderFirst;
  const local = canUseLocalFolder && location === "local";
  const { release, loading: releaseLoading, refresh } = useDesktopRelease({
    enabled: open && webFolderDropHint && !canUseLocalFolder,
  });
  const visitorDownloads = webFolderDropHint
    ? resolveVisitorDownloads(release, { visitorOs: env.visitorOs })
    : null;
  const installer = visitorDownloads?.primary;
  const desktopDownloadHref = installer?.href ?? (env.visitorOs === "linux" ? resolveDesktopDownloadPage(release) : null);

  useEffect(() => {
    if (!open) return;
    setName((fromSessionTitle ?? initialName ?? "").slice(0, NAME_MAX));
    setInstructions("");
    setColor(null);
    setFiles([]);
    setSaving(false);
    setLocation("cloud");
    setWebFolderDropHint(false);
  }, [open, fromSessionTitle, initialName]);

  const nameTrim = name.trim();
  // 本机文件夹项目名称可留空：选好文件夹后用文件夹名。
  const nameInvalid = local ? nameTrim.length > NAME_MAX : nameTrim.length < 1 || nameTrim.length > NAME_MAX;
  const instructionsOver = instructions.length > INSTRUCTIONS_MAX;
  const canSave = !nameInvalid && !instructionsOver && !saving;

  const addFiles = (incoming: File[]) => {
    const seen = new Set(files.map((f) => `${f.name}:${f.size}`));
    const next = [...files];
    let dropped = 0;
    for (const f of incoming) {
      const key = `${f.name}:${f.size}`;
      if (seen.has(key)) continue;
      if (next.length >= FILES_MAX) {
        dropped += 1;
        continue;
      }
      seen.add(key);
      next.push(f);
    }
    setFiles(next);
    if (dropped > 0) toast(`最多添加 ${FILES_MAX} 个文件，已忽略多出的 ${dropped} 个`, "info");
  };

  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      const ok = await onSubmit({
        name: nameTrim || (local ? LOCAL_FOLDER_PLACEHOLDER_NAME : nameTrim),
        instructions: instructions.trim(),
        color,
        files: local ? [] : files,
        ...(local ? { localFolder: { nameFromFolder: nameTrim.length === 0 } } : {}),
      });
      if (ok) onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(o) => {
        if (!saving) onOpenChange(o);
      }}
      title={fromSessionTitle != null ? "从此会话创建项目" : folderFirst ? "新建云端项目" : "新建项目"}
      description={
        fromSessionTitle != null
          ? "创建后，这条会话会移进新项目。"
          : "项目里的会话会共用这里的指令和文件。都可以以后再改。"
      }
      size="lg"
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        nameRef.current?.focus();
      }}
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" onClick={() => void submit()} disabled={!canSave} loading={saving}>
            {fromSessionTitle != null ? "创建并移入" : local ? "创建并选择文件夹" : "创建并开始"}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {canUseLocalFolder ? (
          <Field
            label="工作位置"
            hint={
              local
                ? "创建后会弹出选择框，项目里在本机运行的会话直接读写这个文件夹。"
                : "在云端独立空间里工作，换电脑、用网页版都能继续。"
            }
          >
            <SegmentedControl<WorkLocation>
              size="sm"
              aria-label="工作位置"
              value={location}
              onValueChange={setLocation}
              options={[
                { value: "cloud", label: "云端项目" },
                { value: "local", label: "选择本机文件夹" },
              ]}
            />
          </Field>
        ) : null}

        <Field
          label="名称"
          required={!local}
          error={name.length > 0 && nameInvalid ? `名称需为 1–${NAME_MAX} 个字` : undefined}
        >
          <Input
            ref={nameRef}
            value={name}
            maxLength={NAME_MAX + 8}
            placeholder={local ? "留空则使用文件夹名" : "例如：博士论文第三章"}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
          />
        </Field>

        <Field
          label={
            <span className="flex items-center justify-between gap-2">
              <span>项目指令（可选）</span>
              <span
                className={cn(
                  "oc-badge-craft rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums",
                  instructionsOver ? "text-danger" : "text-faint",
                )}
              >
                {instructions.length} / {INSTRUCTIONS_MAX}
              </span>
            </span>
          }
          hint="这个项目里的所有会话都会遵守；平台安全与产品规则始终优先。"
          error={instructionsOver ? `最多 ${INSTRUCTIONS_MAX} 字` : undefined}
        >
          <Textarea
            value={instructions}
            rows={4}
            placeholder="例如：用学术中文写作；引用格式用 GB/T 7714；不确定的结论标注「待核实」。"
            onChange={(e) => setInstructions(e.target.value)}
            aria-label="项目指令"
          />
        </Field>

        {local ? (
          <div
            data-testid="create-project-local-files-note"
            className="oc-surface-recessed flex items-start gap-2.5 rounded-xl px-3.5 py-3 text-caption leading-relaxed text-muted"
          >
            <FolderOpen size={15} aria-hidden className="mt-0.5 shrink-0 text-accent" />
            <span>创建后将直接读写所选电脑文件夹内的全部文件，无需手动上传</span>
          </div>
        ) : (
        <Field label="参考资料（可选）" hint={`拖进来或点选，最多 ${FILES_MAX} 个。创建后会作为项目参考资料，所有会话可读。`}>
          <div>
            <label
              htmlFor={fileInputId}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                const folders = droppedFolderNames(e.dataTransfer.items);
                if (folders.size > 0) {
                  if (folderFirst) {
                    toast("云端项目只能添加文件。要在本机工作，请从侧栏打开项目文件夹。", "info");
                  } else if (canUseLocalFolder) {
                    toast(
                      "这里只能添加文件。已为你切换到「选择本机文件夹」，创建后可直接读写整个文件夹",
                      "info",
                    );
                    setLocation("local");
                  } else {
                    setWebFolderDropHint(true);
                    toast(
                      "网页版仅支持上传单个文件；安装从简桌面版可直接关联整个本地文件夹",
                      "info",
                    );
                  }
                }
                addFiles(Array.from(e.dataTransfer.files).filter((f) => !folders.has(f.name)));
              }}
              className={cn(
                "oc-surface-recessed flex min-h-16 cursor-pointer items-center justify-center rounded-xl border border-dashed px-4 py-4 text-center text-meta text-muted transition-colors hover:border-border-strong hover:text-fg",
                dragOver ? "border-accent bg-accent-soft text-accent" : "border-border-control",
              )}
            >
              点击或拖拽文件到这里
            </label>
            <input
              id={fileInputId}
              type="file"
              multiple
              className="sr-only"
              aria-label="选择项目文件"
              onChange={(e) => {
                addFiles(Array.from(e.currentTarget.files ?? []));
                e.currentTarget.value = "";
              }}
            />
            {webFolderDropHint && !canUseLocalFolder && (
              <div
                data-testid="create-project-folder-desktop-hint"
                className="oc-surface-recessed mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-caption text-muted"
              >
                <span>网页版仅支持上传单个文件；安装从简桌面版可直接关联整个本地文件夹。</span>
                {desktopDownloadHref ? (
                  <a
                    href={desktopDownloadHref}
                    download={installer?.fileName}
                    target={installer ? undefined : "_blank"}
                    rel={installer ? undefined : "noopener noreferrer"}
                    className="inline-flex shrink-0 items-center gap-1 font-medium text-accent hover:underline max-sm:min-h-11"
                  >
                    <Download size={12.5} aria-hidden />
                    {installer ? "下载桌面版" : "查看 Windows / macOS 桌面版"}
                  </a>
                ) : releaseLoading ? (
                  <output>正在获取安装包…</output>
                ) : (
                  <Button type="button" size="sm" variant="ghost" className="max-sm:min-h-11" onClick={() => void refresh()}>
                    {release ? "暂无匹配的安装包" : "无法获取桌面版"}，重试
                  </Button>
                )}
              </div>
            )}
            {files.length > 0 && (
              <ul className="mt-2.5 flex flex-col gap-1.5" aria-label="待上传文件">
                {files.map((f) => (
                  <li
                    key={`${f.name}:${f.size}`}
                    className="oc-surface-card flex items-center gap-2.5 rounded-xl px-3 py-1.5 text-meta"
                  >
                    <span className="oc-icon-badge size-6 rounded-md" aria-hidden>
                      <FileText size={13} />
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium text-fg">{f.name}</span>
                    <IconButton
                      size="sm"
                      aria-label={`移除 ${f.name}`}
                      onClick={() => setFiles((cur) => cur.filter((x) => x !== f))}
                    >
                      <X size={14} />
                    </IconButton>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Field>
        )}

        <Field label="颜色（可选）">
          <div
            role="radiogroup"
            aria-label="项目颜色"
            className="oc-surface-recessed flex flex-wrap items-center gap-2 rounded-xl p-2.5"
          >
            <button
              type="button"
              role="radio"
              aria-checked={color === null}
              aria-label="无颜色"
              title="无颜色"
              onClick={() => setColor(null)}
              className={cn(
                "oc-btn-tactile flex size-8 items-center justify-center rounded-full border outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-11",
                color === null ? "border-accent bg-surface ring-2 ring-ring" : "border-border-control hover:border-border-strong",
              )}
            >
              <span className="size-4 rounded-full border border-dashed border-muted bg-surface" />
            </button>
            {PROJECT_COLORS.map((c) => (
              <button
                key={c.key}
                type="button"
                role="radio"
                aria-checked={color === c.key}
                aria-label={c.label}
                title={c.label}
                onClick={() => setColor(c.key)}
                className={cn(
                  "oc-btn-tactile flex size-8 items-center justify-center rounded-full border outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-11",
                  color === c.key ? "border-accent bg-surface ring-2 ring-ring" : "border-transparent hover:border-border-strong",
                )}
              >
                <span className={cn("size-5 rounded-full shadow-soft", c.dotClass)} />
              </button>
            ))}
          </div>
        </Field>
        <button type="submit" className="hidden" tabIndex={-1} aria-hidden />
      </form>
    </Modal>
  );
}
