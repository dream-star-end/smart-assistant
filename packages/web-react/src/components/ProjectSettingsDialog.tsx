import { PROJECT_INSTRUCTIONS_MAX_CHARS as INSTRUCTIONS_MAX } from "@openclaude/protocol/taskboardTypes";
import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { apiErrorMessage } from "../lib/api";
import { PROJECT_COLORS } from "../lib/projectColors";
import { isVersionConflict, taskboardApi, type Project as BoardProject } from "../lib/taskboard";
import type { AuthSession, ChatProject, Session } from "../lib/types";
import { cn } from "../lib/utils";
import { ProjectAssetsPanel } from "./ProjectAssetsPanel";
import { ProjectLocalFolderSection } from "./project/ProjectLocalFolder";
import { domainViews, viewSlot } from "../hooks/domainViews";
const ProjectSkillOverlay = viewSlot(async () => (await domainViews().projectSkills()).ProjectSkillOverlay);
import { Alert, Button, Field, Input, Modal, SegmentedControl, Select, Tabs, Textarea, useConfirm } from "./ui";

// 色板定义已下沉到 lib/projectColors(侧栏首屏同步渲染要用,不能反向把本对话框拖进入口闭包);
// 此处 re-export 供既有引用(测试等)继续使用。
export { PROJECT_COLORS } from "../lib/projectColors";

const NAME_MAX = 60;

const SETTINGS_TABS = [
  { value: "settings", label: "设置" },
  { value: "assets", label: "文件" },
] as const;

type DialogTab = (typeof SETTINGS_TABS)[number]["value"];

type CloudWorkspaceKind = "isolated" | "default" | "container_path";

const CLOUD_WORKSPACE_HINT: Record<CloudWorkspaceKind, string> = {
  isolated: "这个项目有自己的云端文件夹，产出不会和其他项目混在一起。",
  default: "和不属于任何项目的会话共用同一个云端文件夹。",
  container_path: "使用先前指定的自定义文件夹；可以改为项目独立空间或共用空间。",
};

export function ProjectSettingsDialog(props: {
  open: boolean;
  project: ChatProject | null;
  /** default 组：只显示资产面板，projectId 传 null。 */
  assetsOnly?: boolean;
  onClose: () => void;
  onSave: (patch: {
    name?: string;
    color?: string | null;
    instructions?: string | null;
    boardProjectId?: string | null;
  }) => Promise<void>;
  demo?: boolean;
  auth?: AuthSession | null;
  authSession?: AuthSession;
  sessions?: Pick<Session, "id" | "title">[];
  onOpenSession?: (sessionId: string) => void;
}): ReactElement | null {
  const {
    open,
    project,
    assetsOnly = false,
    onClose,
    onSave,
    demo = false,
    auth = null,
    authSession,
    sessions,
    onOpenSession,
  } = props;
  const titleId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<DialogTab>("settings");
  const [name, setName] = useState("");
  const [color, setColor] = useState<string | null>(null);
  const [instructions, setInstructions] = useState("");
  const [boardProjectId, setBoardProjectId] = useState<string>("");
  const [boardProjects, setBoardProjects] = useState<BoardProject[]>([]);
  const [boardListErr, setBoardListErr] = useState<string | null>(null);
  const [contextVersion, setContextVersion] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  /** 云端工作区（看板项目 workspaceSpec）；null = 看板尚未在云端创建（首次使用时自动建独立空间）。 */
  const [cloudWorkspace, setCloudWorkspace] = useState<CloudWorkspaceKind | null>(null);
  const cloudWorkspaceBaseRef = useRef<CloudWorkspaceKind | null>(null);
  /**
   * 看板项目自带的指令与文本域里用户已写的内容不同：不再直接覆盖（PS-01 数据丢失），
   * 先挂起等用户选「覆盖 / 保留」。null = 无待决。
   */
  const [pendingBoardInstructions, setPendingBoardInstructions] = useState<string | null>(null);
  /** 本次打开期间用户是否手动改过看板绑定：首次打开（项目已绑看板）沿用看板指令回填的旧行为。 */
  const boardTouchedRef = useRef(false);
  /** 文本域当前值的镜像：异步回调里读快照，不把 instructions 放进拉取 effect 的依赖。 */
  const instructionsRef = useRef(instructions);
  instructionsRef.current = instructions;
  /**
   * 脏检查基线（PS-03）：打开时取自 project；首次打开自动回填看板指令时同步更新，
   * 这样「什么都没改」的用户关闭时不会被误拦。
   */
  const baselineRef = useRef({ name: "", color: null as string | null, instructions: "", boardProjectId: "" });
  const [confirmDiscard, confirmDiscardEl] = useConfirm();

  useEffect(() => {
    if (!open) return;
    setTab(assetsOnly ? "assets" : "settings");
    setError("");
    setSaving(false);
    setPendingBoardInstructions(null);
    boardTouchedRef.current = false;
    setCloudWorkspace(null);
    cloudWorkspaceBaseRef.current = null;
    if (project) {
      setName(project.name);
      setColor(project.color ?? null);
      setInstructions(project.instructions ?? "");
      setBoardProjectId(project.boardProjectId ?? "");
      setContextVersion(null);
      baselineRef.current = {
        name: project.name,
        color: project.color ?? null,
        instructions: project.instructions ?? "",
        boardProjectId: project.boardProjectId ?? "",
      };
    }
  }, [open, project, assetsOnly]);

  const loadBoardList = () => {
    if (!authSession) return;
    setBoardListErr(null);
    return taskboardApi
      .listProjects(authSession)
      .then((items) => {
        setBoardProjects(items);
        setBoardListErr(null);
      })
      .catch((e) => {
        setBoardProjects([]);
        setBoardListErr(apiErrorMessage(e, "看板列表加载失败"));
      });
  };

  useEffect(() => {
    if (!open || assetsOnly || !authSession) return;
    let cancelled = false;
    setBoardListErr(null);
    void taskboardApi
      .listProjects(authSession)
      .then((items) => {
        if (!cancelled) {
          setBoardProjects(items);
          setBoardListErr(null);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setBoardProjects([]);
          setBoardListErr(apiErrorMessage(e, "看板列表加载失败"));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, assetsOnly, authSession]);

  // 云端工作区状态来自已拉到的看板项目列表；看板尚未创建时保持 null。
  useEffect(() => {
    const board = project?.boardProjectId ? boardProjects.find((p) => p.id === project.boardProjectId) : undefined;
    const kind: CloudWorkspaceKind | null = board ? (board.workspaceSpec?.kind ?? "default") : null;
    cloudWorkspaceBaseRef.current = kind;
    setCloudWorkspace(kind);
  }, [boardProjects, project?.boardProjectId]);

  useEffect(() => {
    setPendingBoardInstructions(null);
    if (!open || assetsOnly || !authSession || !boardProjectId.trim()) return;
    let cancelled = false;
    void taskboardApi
      .getProjectContext(authSession, boardProjectId.trim())
      .then((ctx) => {
        if (cancelled) return;
        setContextVersion(typeof ctx.version === "number" ? ctx.version : 0);
        const incoming =
          typeof ctx.instructions === "string"
            ? ctx.instructions
            : ctx.instructions === null
              ? ""
              : undefined;
        if (incoming === undefined) return;
        // 首次打开（项目已绑看板）：看板指令是权威，直接回填（旧行为）。
        // 用户在本次打开中手动切换看板：文本域为空或内容一致时直接回填；
        // 已有不同内容则挂起，交给用户决定覆盖还是保留（PS-01）。
        const cur = instructionsRef.current;
        if (!boardTouchedRef.current || cur.trim() === "" || cur === incoming) {
          setInstructions(incoming);
          // 程序回填不算用户改动：把基线一起挪过去，关闭时不误报「有未保存修改」（PS-03）。
          if (!boardTouchedRef.current) baselineRef.current.instructions = incoming;
        } else {
          setPendingBoardInstructions(incoming);
        }
      })
      .catch(() => {
        if (!cancelled) setContextVersion(0);
      });
    return () => {
      cancelled = true;
    };
  }, [open, assetsOnly, authSession, boardProjectId]);

  if (!assetsOnly && !project) return null;

  const activeTab: DialogTab = assetsOnly ? "assets" : tab;
  const nameTrim = name.trim();
  const nameInvalid = nameTrim.length < 1 || nameTrim.length > NAME_MAX;
  const instructionsOver = instructions.length > INSTRUCTIONS_MAX;
  const canSave = !nameInvalid && !instructionsOver && !saving;
  const showSettings = !assetsOnly && activeTab === "settings";
  const base = baselineRef.current;
  const dirty =
    !assetsOnly &&
    (name !== base.name ||
      color !== base.color ||
      instructions !== base.instructions ||
      boardProjectId !== base.boardProjectId ||
      cloudWorkspace !== cloudWorkspaceBaseRef.current);

  /** 关闭（Esc / 遮罩 / 取消）此前没有脏检查，编辑中的名称 / 指令误触即丢（PS-03）。 */
  const requestClose = () => {
    if (saving) return;
    if (!dirty) {
      onClose();
      return;
    }
    void confirmDiscard({
      title: "放弃未保存的修改？",
      body: "名称、颜色、指令、工作区或看板绑定有改动尚未保存，关闭后这些改动会丢失。",
      confirmText: "放弃修改",
      cancelText: "继续编辑",
      danger: true,
    }).then((ok) => {
      if (ok === true) onClose();
    });
  };

  const handleOpenChange = (next: boolean) => {
    if (!next) requestClose();
  };

  const handleSave = async () => {
    if (!canSave || assetsOnly) return;
    setSaving(true);
    setError("");
    try {
      const boundId = boardProjectId.trim() === "" ? null : boardProjectId.trim();
      const workspaceBoardId = project?.boardProjectId ?? null;
      if (
        workspaceBoardId &&
        authSession &&
        cloudWorkspace &&
        cloudWorkspace !== "container_path" &&
        cloudWorkspace !== cloudWorkspaceBaseRef.current
      ) {
        await taskboardApi.patchProject(authSession, workspaceBoardId, { workspaceSpec: { kind: cloudWorkspace } });
        cloudWorkspaceBaseRef.current = cloudWorkspace;
      }
      if (boundId && authSession) {
        const expected = contextVersion ?? 0;
        await taskboardApi.putProjectContext(authSession, boundId, {
          expectedVersion: expected,
          instructions: instructions.trim() === "" ? null : instructions,
        });
        await onSave({
          name: nameTrim,
          color,
          boardProjectId: boundId,
        });
      } else {
        await onSave({
          name: nameTrim,
          color,
          instructions: instructions.trim() === "" ? null : instructions,
          boardProjectId: boundId,
        });
      }
      onClose();
    } catch (e) {
      // 看板指令 expectedVersion 冲突（他处刚改过）与普通失败此前同报一句话（PS-07）：
      // 冲突要告诉用户「重新打开再保存」，否则只会反复撞同一个版本号。
      setError(
        isVersionConflict(e)
          ? "看板项目的指令刚被他处修改，请关闭后重新打开本对话框再保存。"
          : apiErrorMessage(e, "保存项目设置失败"),
      );
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={handleOpenChange}
      title={<span id={titleId}>{assetsOnly ? "未分类的文件" : "项目设置"}</span>}
      description={
        assetsOnly
          ? "没放进项目的会话里上传的文件和专家产出。"
          : activeTab === "assets"
            ? "这个项目的上传文件和专家产出。"
            : "项目指令会在该项目下的会话里作为额外偏好生效，不会覆盖平台规则。"
      }
      size="lg"
      fixedHeight
      mobile="sheet"
      onOpenAutoFocus={(e) => {
        if (assetsOnly || activeTab === "assets") return;
        e.preventDefault();
        nameRef.current?.focus();
      }}
      toolbar={
        assetsOnly ? undefined : (
          <Tabs
            value={activeTab}
            onValueChange={(v) => setTab(v as DialogTab)}
            items={[...SETTINGS_TABS]}
            idBase="project-settings"
            aria-label="项目设置分区"
          />
        )
      }
      footer={
        showSettings ? (
          <>
            <Button variant="secondary" onClick={requestClose} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void handleSave()} disabled={!canSave} loading={saving}>
              保存
            </Button>
          </>
        ) : undefined
      }
    >
      {showSettings ? (
        <div id="project-settings-panel-settings" role="tabpanel" className="flex flex-col gap-4">
          <Field
            label="名称"
            required
            error={
              name.length > 0 && nameInvalid
                ? `名称需为 1–${NAME_MAX} 个字`
                : undefined
            }
          >
            <Input
              ref={nameRef}
              value={name}
              maxLength={NAME_MAX + 8}
              onChange={(e) => setName(e.target.value)}
              autoComplete="off"
            />
          </Field>

          <Field label="颜色" hint="可选。无颜色时侧栏只显示名称。">
            {/* 色块桌面 32px；触屏升到 44px 触控靶（PS-04）。 */}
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
                {/* 虚线圈用 muted 描边：深色下 border-strong 几乎不可见（PS-05）。 */}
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

          {/* 有看板的项目(开启项目层后所有新项目)绑定是自动且永久的,不再让用户选。 */}
          {project?.boardProjectId ? (
            <Field label="云端工作区" hint={cloudWorkspace ? CLOUD_WORKSPACE_HINT[cloudWorkspace] : "首次在云端使用时自动创建项目独立空间。"}>
              {cloudWorkspace ? (
                <SegmentedControl<CloudWorkspaceKind>
                  size="sm"
                  aria-label="云端工作区"
                  value={cloudWorkspace}
                  onValueChange={setCloudWorkspace}
                  options={[
                    { value: "isolated", label: "项目独立空间" },
                    { value: "default", label: "与其他会话共用" },
                    ...(cloudWorkspaceBaseRef.current === "container_path"
                      ? [{ value: "container_path" as const, label: "自定义文件夹" }]
                      : []),
                  ]}
                />
              ) : (
                <p className="text-caption text-muted">项目独立空间</p>
              )}
            </Field>
          ) : null}

          {project ? (
            <ProjectLocalFolderSection projectId={project.id} authSession={demo ? null : auth} demo={demo} />
          ) : null}

          {!project?.boardProjectId && (
            <>
          <Field
            label="绑定任务面板项目"
            hint="绑定后，聊天与任务看板各阶段将共用项目指令、文件资产、技能和正式记忆。未绑定 GitHub 仓库的会话使用项目工作区；代码仓库同步就绪后，会话会自动切换到最新代码快照。"
          >
            {boardListErr ? (
              <Alert
                tone="danger"
                density="compact"
                className="mb-2"
                action={
                  <Button size="sm" variant="secondary" onClick={() => void loadBoardList()}>
                    重试
                  </Button>
                }
              >
                看板列表加载失败
              </Alert>
            ) : null}
            {/* 与设计系统其它下拉同构（ui/Select），不再手写裸 <select> 类名（PS-02）。 */}
            <Select
              inputSize="sm"
              value={boardProjectId}
              onValueChange={(v) => {
                boardTouchedRef.current = true;
                setBoardProjectId(v);
              }}
              options={[
                { value: "", label: "不绑定" },
                ...boardProjects.map((p) => ({ value: p.id, label: `${p.key} · ${p.name}` })),
              ]}
              aria-label="绑定任务面板项目"
              disabled={!!boardListErr}
            />
          </Field>
            </>
          )}

          <Field
            label={
              // 字数计数并入标签行：原来落在文本域下方，默认高度下被 footer 遮住要滚动才见（PS-06）。
              <span className="flex items-center justify-between gap-2">
                <span>项目指令</span>
                <span
                  aria-live="polite"
                  className={cn(
                    "oc-badge-craft rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums",
                    instructionsOver ? "text-danger" : "text-faint",
                  )}
                >
                  {instructions.length} / {INSTRUCTIONS_MAX}
                </span>
              </span>
            }
            hint="写入后，该项目下新建与已有会话都会带上这段偏好；平台安全与产品规则始终优先。"
            error={instructionsOver ? `最多 ${INSTRUCTIONS_MAX} 字` : undefined}
          >
            <Textarea
              value={instructions}
              rows={6}
              onChange={(e) => setInstructions(e.target.value)}
              aria-label="项目指令"
            />
          </Field>
          {pendingBoardInstructions !== null ? (
            <Alert
              tone="warning"
              density="compact"
              aria-live="polite"
              action={
                <span className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setInstructions(pendingBoardInstructions);
                      setPendingBoardInstructions(null);
                    }}
                  >
                    用看板指令覆盖
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setPendingBoardInstructions(null)}>
                    保留当前内容
                  </Button>
                </span>
              }
            >
              所选看板项目自带的指令与当前内容不同。保存时以文本域内容为准。
            </Alert>
          ) : null}

          {authSession && boardProjectId.trim() ? (
            <ProjectSkillOverlay
              auth={authSession}
              projectId={boardProjectId.trim()}
              onVersionChange={setContextVersion}
              className="mx-0 mb-0"
            />
          ) : null}

          {error ? (
            <Alert tone="danger" density="compact">
              {error}
            </Alert>
          ) : null}
        </div>
      ) : authSession ? (
        <div id="project-settings-panel-assets" role="tabpanel">
          <ProjectAssetsPanel
            projectId={assetsOnly ? null : (project?.id ?? null)}
            demo={demo}
            auth={auth}
            authSession={authSession}
            sessions={sessions}
            onOpenSession={onOpenSession}
          />
        </div>
      ) : (
        <Alert tone="warning" density="compact">
          登录后才能管理项目文件。
        </Alert>
      )}
      {/* 放在分区条件之外：切到「资产」Tab 再按 Esc，脏检查确认框也得挂着（PS-03）。 */}
      {confirmDiscardEl}
    </Modal>
  );
}
