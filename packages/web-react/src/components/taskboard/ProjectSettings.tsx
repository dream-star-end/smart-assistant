import { Archive, Brain, FolderCog, FolderPlus, Layers, Pencil } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { AuthEpochStaleError } from '../../lib/api'
import { isImeComposingKeyEvent } from '../../lib/ime'
import {
  type BoardAgent,
  BUILTIN_TEMPLATE_OPTIONS,
  type Project,
  type ProjectCreateInput,
  type ProjectPatchInput,
  taskboardApi,
  taskboardErrorMessage,
} from '../../lib/taskboard'
import { PROJECT_KEY_MAX, projectKeyProblem, suggestProjectKey } from '../../lib/taskboardProjectKey'
import type { AuthSession } from '../../lib/types'
import { domainViews, viewSlot } from "../../hooks/domainViews";
const ProjectMemorySection = viewSlot(async () => (await domainViews().projectMemory()).ProjectMemorySection);
import { Badge, Button, Field, IconButton, Input, Textarea, useConfirm, useToast } from '../ui'
import { PanelSheet } from './PanelSheet'
import { StageAgentSelect } from './StageAgentSelect'

type Mode = 'create' | 'edit'
type WorkspaceKind = 'default' | 'isolated' | 'container_path'

const WORKSPACE_KIND_LABEL: Record<WorkspaceKind, string> = {
  isolated: '项目独立空间',
  default: '与其他会话共用的工作区',
  container_path: '自定义目录',
}

/**
 * 工作区选项:只给用户能选的两种(审计 T-14 / P0-4)。手填容器绝对路径的入口已移除;
 * 早先设成「自定义目录」的项目在编辑时只读保留这一项,可改成下面两种之一。
 */
const WORKSPACE_OPTIONS: Array<{ kind: WorkspaceKind; label: string; hint: string }> = [
  {
    kind: 'isolated',
    label: WORKSPACE_KIND_LABEL.isolated,
    hint: '推荐。为这个项目单独准备一个空间，专家的产出不会和其他项目混在一起。',
  },
  {
    kind: 'default',
    label: WORKSPACE_KIND_LABEL.default,
    hint: '和不属于任何项目的会话用同一个空间，文件彼此可见。',
  },
]

const LEGACY_WORKSPACE_OPTION = {
  kind: 'container_path' as const,
  label: WORKSPACE_KIND_LABEL.container_path,
  hint: '这个项目沿用之前设置的自定义目录，保持不变即可；也可以改成下面任一种。',
}

export function ProjectSettings({
  auth,
  agents,
  current,
  onCreate,
  onPatch,
  onArchive,
  onUnarchive,
  compact = false,
  mode: modeProp,
  onModeChange,
  hideTrigger = false,
}: {
  auth: AuthSession
  agents?: readonly BoardAgent[]
  current: Project | null
  onCreate: (input: ProjectCreateInput) => Promise<Project | null>
  onPatch: (id: string, input: ProjectPatchInput) => Promise<Project | null>
  onArchive: (id: string) => Promise<boolean>
  onUnarchive: (id: string) => Promise<boolean>
  compact?: boolean
  /** 受控打开:'create' / 'edit' / null(TaskboardView 的移动端「配置」菜单与空态从外部打开)。不传则自管。 */
  mode?: Mode | null
  onModeChange?: (mode: Mode | null) => void
  /** 由外部提供入口时隐藏自带按钮。 */
  hideTrigger?: boolean
}) {
  const toast = useToast()
  const [confirm, confirmEl] = useConfirm()
  const [modeState, setModeState] = useState<Mode | null>(null)
  const mode = modeProp !== undefined ? modeProp : modeState
  const setMode = (next: Mode | null) => {
    setModeState(next)
    onModeChange?.(next)
  }
  /** 新建时用户手填的项目标识;空串 = 按项目名自动生成。 */
  const [keyDraft, setKeyDraft] = useState('')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [saving, setSaving] = useState(false)
  const [projects, setProjects] = useState<Project[]>([])
  const [templateIds, setTemplateIds] = useState<string[]>(() =>
    BUILTIN_TEMPLATE_OPTIONS.map((t) => t.id),
  );
  const [templatesCustomized, setTemplatesCustomized] = useState(false);
  const [executionAgentId, setExecutionAgentId] = useState('');
  const [workspaceKind, setWorkspaceKind] = useState<WorkspaceKind>('isolated')
  const advancedRef = useRef<HTMLDetailsElement>(null)
  const keyInputRef = useRef<HTMLInputElement>(null)

  const open = mode !== null
  const archived = useMemo(() => projects.filter((p) => p.archivedAt != null), [projects])
  // 含已归档项目:标识全局唯一,归档的也占着。
  const takenKeys = useMemo(() => new Set(projects.map((p) => p.key)), [projects])
  const keyTyped = keyDraft.trim()
  const projectKey = mode === 'create' ? keyTyped || suggestProjectKey(name, takenKeys) : (current?.key ?? '')
  // 只有用户手填了不合法的值才拦;自动生成的一定合法。
  const keyError = mode === 'create' && keyTyped ? projectKeyProblem(keyTyped, takenKeys) : null
  const legacyWorkspace = mode === 'edit' && current?.workspaceSpec?.kind === 'container_path'
  const workspaceOptions = legacyWorkspace ? [LEGACY_WORKSPACE_OPTION, ...WORKSPACE_OPTIONS] : WORKSPACE_OPTIONS

  useEffect(() => {
    if (mode === 'edit' && current) {
      setName(current.name)
      setDescription(current.description ?? '')
      setWorkspaceKind(current.workspaceSpec?.kind ?? 'default')
    }
    if (mode === 'create') {
      setKeyDraft('')
      setName('')
      setDescription('')
      setTemplateIds(BUILTIN_TEMPLATE_OPTIONS.map((t) => t.id))
      setTemplatesCustomized(false)
      setExecutionAgentId('')
      setWorkspaceKind('isolated')
    }
  }, [mode, current])

  useEffect(() => {
    if (mode === null) return
    let cancelled = false
    void taskboardApi
      .listProjects(auth, true)
      .then((items) => {
        if (!cancelled) setProjects(items)
      })
      .catch((e) => {
        // 新建时这份列表只用来避开重复标识,拿不到就由服务端兜底查重。
        if (e instanceof AuthEpochStaleError || cancelled || mode !== 'edit') return
        toast(taskboardErrorMessage(e, '加载已归档项目失败'), 'error')
      })
    return () => {
      cancelled = true
    }
  }, [auth, mode, toast])

  const close = () => setMode(null)

  // 「自定义目录」原样保留:不回传 workspaceSpec,服务端继续沿用原来的设置。
  const workspaceSpecPayload = () =>
    workspaceKind === 'container_path' ? undefined : { kind: workspaceKind }

  const editProjectKey = () => {
    if (advancedRef.current) advancedRef.current.open = true
    keyInputRef.current?.focus()
  }

  const submitCreate = async () => {
    const title = name.trim();
    if (!title) {
      toast("请填写项目名称", "error");
      return;
    }
    if (keyError) return;
    if (templatesCustomized && templateIds.length > 0 && !executionAgentId) {
      toast("已勾选内置流水线模板，请选择默认执行助手，或取消勾选模板", "error");
      return;
    }
    setSaving(true);
    try {
      const seedBuiltin = Boolean(executionAgentId) && templateIds.length > 0;
      const allBuiltin = BUILTIN_TEMPLATE_OPTIONS.every((t) => templateIds.includes(t.id));
      const created = await onCreate({
        key: projectKey,
        name: title,
        description: description.trim() || null,
        workspaceSpec: { kind: workspaceKind },
        templateIds: seedBuiltin ? (allBuiltin ? undefined : templateIds) : [],
        ...(seedBuiltin ? { executionAgentId } : {}),
      });
      if (created) close();
    } finally {
      setSaving(false);
    }
  };

  const submitEdit = async () => {
    if (!current) return
    const title = name.trim()
    if (!title) {
      toast('请填写项目名称', 'error')
      return
    }
    const spec = workspaceSpecPayload()
    setSaving(true)
    try {
      const updated = await onPatch(current.id, {
        name: title,
        description: description.trim() || null,
        ...(spec ? { workspaceSpec: spec } : {}),
      })
      if (updated) close()
    } finally {
      setSaving(false)
    }
  }

  const archiveCurrent = async () => {
    if (!current) return
    // 归档可随时撤销,按普通操作确认,不走红色危险样式(P2-4)。
    const ok = await confirm({
      title: `归档「${current.name}」？`,
      body: '归档后项目不再出现在项目切换里，任务都会保留，随时可以取消归档。',
      confirmText: '归档',
      cancelText: '返回',
    })
    if (!ok) return
    setSaving(true)
    try {
      const done = await onArchive(current.id)
      if (done) close()
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      {hideTrigger ? null : compact ? (
        <IconButton
          data-testid={current ? 'project-edit-open' : 'project-create-open'}
          aria-label={current ? '管理项目' : '新建项目'}
          title={current ? '管理项目' : '新建项目'}
          shape="square"
          onClick={() => setMode(current ? 'edit' : 'create')}
        >
          <FolderCog size={16} />
        </IconButton>
      ) : (
        <>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="project-create-open"
            onClick={() => setMode('create')}
          >
            <FolderPlus size={14} />
            新建项目
          </Button>
          {current && (
            <IconButton
              data-testid="project-edit-open"
              aria-label="管理项目"
              title="管理项目"
              shape="square"
              onClick={() => setMode('edit')}
            >
              <Pencil size={16} />
            </IconButton>
          )}
        </>
      )}
      <PanelSheet
        open={open}
        onOpenChange={(next) => {
          if (!next) close()
        }}
        title={mode === 'edit' ? '管理项目' : '新建项目'}
        hint={
          mode === 'edit'
            ? '项目标识创建后不可改；归档的项目默认隐藏，随时可以恢复。'
            : '创建后会自动切到该项目。填写项目名称即可快速创建，标识、工作区与流程模板收在「高级设置」中。'
        }
        testId={mode === 'edit' ? 'project-edit' : 'project-create'}
        headerExtra={
          mode === 'edit' ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="project-create-from-edit"
              onClick={() => setMode('create')}
            >
              <FolderPlus size={14} />
              新建项目
            </Button>
          ) : undefined
        }
      >
        <div className="oc-surface-card flex flex-col gap-3 rounded-xl p-3.5">
          <Field label="项目名称" required>
            <Input
              aria-label="项目名称"
              data-testid="project-name"
              inputSize="sm"
              value={name}
              placeholder="例如：季度复盘、官网改版"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposingKeyEvent(e)) return
                if (e.key === 'Enter') void (mode === 'edit' ? submitEdit() : submitCreate())
              }}
            />
          </Field>
          {mode === 'create' ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-muted">
              <span>
                {projectKey ? (
                  <>
                    标识{' '}
                    <span
                      className={keyError ? 'font-mono font-medium text-danger' : 'font-mono font-medium text-fg'}
                      data-testid="project-key-preview"
                    >
                      {projectKey}
                    </span>
                    {keyError ? <span className="ml-1.5 text-danger">（{keyError}）</span> : null}
                  </>
                ) : (
                  '项目标识将根据名称自动生成'
                )}
              </span>
              <button
                type="button"
                data-testid="project-key-edit"
                className="text-accent hover:underline"
                onClick={editProjectKey}
              >
                修改
              </button>
            </div>
          ) : (
            <div className="text-caption text-muted">
              项目标识{' '}
              <span className="font-mono font-medium text-fg" data-testid="project-key-readonly">
                {projectKey}
              </span>
              {' · '}创建后不可改
            </div>
          )}
          <Field label="说明" hint="可选">
            <Textarea
              aria-label="项目说明"
              data-testid="project-description"
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>
          {mode === 'edit' && (
            <Field
              label="工作区"
              hint="绑定到本项目的会话默认在这里存放文件；若会话绑定了 GitHub 仓库且仓库已就绪，会优先使用仓库目录。"
            >
              <div className="flex flex-col gap-2" data-testid="project-workspace-spec">
                {workspaceOptions.map((opt) => {
                  const selected = workspaceKind === opt.kind
                  return (
                    <label
                      key={opt.kind}
                      className={`flex cursor-pointer items-start gap-2.5 rounded-xl px-3 py-2.5 text-body text-fg transition-all ${
                        selected
                          ? 'oc-surface-card ring-1 ring-accent/55'
                          : 'oc-surface-recessed hover:border-border-strong'
                      }`}
                    >
                      <input
                        type="radio"
                        name="project-workspace-kind"
                        className="mt-1 accent-accent"
                        data-testid={`project-workspace-${opt.kind}`}
                        checked={selected}
                        onChange={() => setWorkspaceKind(opt.kind)}
                      />
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="font-medium">{opt.label}</span>
                        <span className="text-caption leading-snug text-muted">{opt.hint}</span>
                      </span>
                    </label>
                  )
                })}
              </div>
            </Field>
          )}
        </div>
        {mode === "create" && templateIds.length > 0 && (
          <StageAgentSelect
            auth={auth}
            agents={agents}
            value={executionAgentId}
            onValueChange={setExecutionAgentId}
            label="默认执行助手（可选）"
            required={false}
            placeholder="暂不选择（可稍后在高级设置中配置）"
            hint="可选。选定助手后会自动配置默认执行流程；暂不选择也可直接创建项目，后续随时在「··· → 高级设置」中调整。"
          />
        )}
        {mode === "create" && (
          <details
            ref={advancedRef}
            data-testid="project-create-advanced"
            className="oc-surface-card rounded-xl p-3.5"
          >
            <summary className="cursor-pointer select-none text-body font-medium text-fg">
              高级设置（项目标识、工作区与流水线模板）
            </summary>
            <div className="mt-3 flex flex-col gap-3 border-t border-border/60 pt-3">
              <Field
                label="项目标识"
                hint="可选，留空按名称自动生成。用于任务编号前缀（如 OCV5-1），2–12 位英文字母或数字，以字母开头，创建后不可改。"
                error={keyError ?? undefined}
              >
                <Input
                  ref={keyInputRef}
                  aria-label="项目标识"
                  data-testid="project-key"
                  inputSize="sm"
                  value={keyDraft}
                  maxLength={PROJECT_KEY_MAX}
                  placeholder={projectKey || '根据项目名称自动生成'}
                  onChange={(e) => setKeyDraft(e.target.value.toUpperCase())}
                />
              </Field>
              <Field
                label="工作区"
                hint="绑定到本项目的会话默认在这里存放文件；若会话绑定了 GitHub 仓库且仓库已就绪，会优先使用仓库目录。"
              >
                <div className="flex flex-col gap-2" data-testid="project-workspace-spec">
                  {WORKSPACE_OPTIONS.map((opt) => {
                    const selected = workspaceKind === opt.kind;
                    return (
                      <label
                        key={opt.kind}
                        className={`flex cursor-pointer items-start gap-2.5 rounded-xl px-3 py-2.5 text-body text-fg transition-all ${
                          selected
                            ? "oc-surface-card ring-1 ring-accent/55"
                            : "oc-surface-recessed hover:border-border-strong"
                        }`}
                      >
                        <input
                          type="radio"
                          name="project-workspace-kind"
                          className="mt-1 accent-accent"
                          data-testid={`project-workspace-${opt.kind}`}
                          checked={selected}
                          onChange={() => setWorkspaceKind(opt.kind)}
                        />
                        <span className="flex min-w-0 flex-col gap-0.5">
                          <span className="font-medium">{opt.label}</span>
                          <span className="text-caption leading-snug text-muted">{opt.hint}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </Field>
              <Field
                label="流水线模板"
                hint="选定默认执行助手后将自动套用所选内置模板；也可创建后在任务看板右上角「··· → 高级设置 → 模板库」中随时套用。内置模板不可删除。"
              >
                <div className="flex flex-col gap-1.5" data-testid="project-templates">
                  {BUILTIN_TEMPLATE_OPTIONS.map((t) => {
                    const checked = templateIds.includes(t.id);
                    return (
                      <label
                        key={t.id}
                        className={`flex cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-body text-fg transition-all ${
                          checked
                            ? "oc-surface-card ring-1 ring-accent/40"
                            : "oc-surface-recessed hover:border-border-strong"
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="oc-checkbox-box accent-accent"
                          data-testid={`project-template-${t.id}`}
                          checked={checked}
                          onChange={() => {
                            setTemplatesCustomized(true);
                            setTemplateIds((cur) =>
                              checked ? cur.filter((id) => id !== t.id) : [...cur, t.id],
                            );
                          }}
                        />
                        <span className="min-w-0 flex-1 truncate font-medium">{t.name}</span>
                        <Badge size="sm" tone="info">
                          内置
                        </Badge>
                      </label>
                    );
                  })}
                </div>
              </Field>
            </div>
          </details>
        )}
        <div className="flex flex-wrap gap-1.5">
          {mode === "create" ? (
            <Button
              type="button"
              size="sm"
              variant="primary"
              loading={saving}
              data-testid="project-create-submit"
              disabled={Boolean(keyError) || (templatesCustomized && templateIds.length > 0 && !executionAgentId)}
              onClick={() => void submitCreate()}
            >
              创建项目
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="primary"
              loading={saving}
              data-testid="project-edit-save"
              onClick={() => void submitEdit()}
            >
              保存
            </Button>
          )}
        </div>
        {mode === 'edit' && current && (
          <>
            <ProjectContextPanel auth={auth} project={current} />
            <div className="oc-surface-card flex flex-col gap-2.5 rounded-xl p-3.5">
              <div className="flex items-center gap-2">
                <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-lg" aria-hidden>
                  <Brain size={14} />
                </span>
                <h3 className="text-section font-semibold tracking-tight text-fg">项目记忆</h3>
              </div>
              <p className="text-caption leading-relaxed text-muted">
                可在左侧「记忆 → 项目记忆」集中管理所有项目的记忆与待确认建议，也可直接在此处理当前项目条目。
              </p>
              <ProjectMemorySection
                auth={auth}
                projectId={current.id}
                projectName={current.name}
                compact
              />
            </div>
          </>
        )}
        {mode === 'edit' && archived.length > 0 && (
          <div className="oc-surface-card flex flex-col gap-2.5 rounded-xl p-3.5">
            <div className="flex items-center gap-2">
              <span className="oc-icon-badge size-7 rounded-lg" aria-hidden>
                <Archive size={14} />
              </span>
              <h3 className="text-section font-semibold tracking-tight text-fg">已归档项目</h3>
            </div>
            <p className="text-caption text-muted">默认不出现在顶栏下拉里。</p>
            {archived.map((p) => (
              <div
                key={p.id}
                className="oc-surface-recessed flex items-center justify-between gap-2 rounded-lg px-3 py-2"
              >
                <span className="min-w-0 truncate text-body font-medium text-fg">
                  {p.key} {p.name}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid={`project-unarchive-${p.id}`}
                  onClick={() => {
                    void onUnarchive(p.id).then((ok) => {
                      if (ok) {
                        setProjects((cur) => cur.map((x) => (x.id === p.id ? { ...x, archivedAt: null } : x)))
                      }
                    })
                  }}
                >
                  取消归档
                </Button>
              </div>
            ))}
          </div>
        )}
        {mode === 'edit' && current && !current.archivedAt && (
          // 归档可随时撤销，单独放在底部次要操作区，不作为红色危险操作（P2-4）。
          <section
            className="oc-surface-card flex flex-col gap-2.5 rounded-xl p-3.5"
            data-testid="project-archive-section"
          >
            <div className="flex items-center gap-2">
              <span className="oc-icon-badge size-7 rounded-lg" aria-hidden>
                <Archive size={14} />
              </span>
              <h3 className="text-section font-semibold tracking-tight text-fg">归档项目</h3>
            </div>
            <p className="text-caption leading-relaxed text-muted">
              归档后项目不再出现在切换列表里，任务都会保留，随时可以取消归档。
            </p>
            <div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                loading={saving}
                data-testid="project-archive"
                onClick={() => void archiveCurrent()}
              >
                归档项目
              </Button>
            </div>
          </section>
        )}
      </PanelSheet>
      {confirmEl}
    </>
  )
}

/** 注入槽的技术名 → 用户能读懂的说法;未知的原样显示。 */
const SLOT_LABEL: Record<string, string> = {
  'project.instructions': '项目说明',
  'memory.official': '项目记忆',
  'live.git_status': '实时 git 状态',
  'live.workspace': '实时工作区信息',
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function describeWorkspace(spec: unknown): string {
  if (!spec || typeof spec !== 'object') return WORKSPACE_KIND_LABEL.default
  const kind = String((spec as { kind?: unknown }).kind ?? 'default') as WorkspaceKind
  return WORKSPACE_KIND_LABEL[kind] ?? WORKSPACE_KIND_LABEL.default
}

function ProjectContextPanel({ auth, project }: { auth: AuthSession; project: Project }) {
  const toast = useToast()
  const [summary, setSummary] = useState<Record<string, unknown> | null>(null)
  const [preview, setPreview] = useState<Record<string, unknown> | null>(null)
  useEffect(() => {
    let cancelled = false
    void taskboardApi
      .getProjectContext(auth, project.id)
      .then((res) => {
        if (!cancelled) setSummary(res)
      })
      .catch((e) => {
        if (!cancelled) toast(taskboardErrorMessage(e, '加载项目上下文失败'), 'error')
      })
    return () => {
      cancelled = true
    }
  }, [auth, project.id, toast])
  const version = summary?.version ?? project.contextVersion ?? 0
  return (
    <div className="oc-surface-card flex flex-col gap-2.5 rounded-xl p-3.5" data-testid="project-context-panel">
      <div className="flex items-center gap-2">
        <span className="oc-icon-badge oc-icon-badge-info size-7 rounded-lg" aria-hidden>
          <Layers size={14} />
        </span>
        <h3 className="text-section font-semibold tracking-tight text-fg">项目上下文</h3>
      </div>
      <p className="text-caption leading-relaxed text-muted">
        专家开工时会带上这些项目信息；其中的实时信息（如 git 状态）每次执行时重新读取。
      </p>
      {summary && (
        <p className="oc-surface-recessed rounded-lg px-2.5 py-1.5 text-caption text-muted" title={`上下文版本 v${String(version)}`}>
          工作区：<span className="font-medium text-fg">{describeWorkspace(summary.workspaceSpec ?? project.workspaceSpec)}</span>
        </p>
      )}
      <div>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="project-context-preview"
          onClick={() => {
            void taskboardApi
              .previewProjectContext(auth, project.id)
              .then((res) => setPreview(res))
              .catch((e) => toast(taskboardErrorMessage(e, '预览失败'), 'error'))
          }}
        >
          预览专家将看到的项目信息
        </Button>
      </div>
      {preview && Array.isArray(preview.slots) && (
        <ul className="flex flex-col gap-1.5 text-caption text-muted" data-testid="project-context-slots">
          {(preview.slots as Array<{ name: string; bytes: number; redacted?: boolean; volatile?: boolean }>).map(
            (s) => (
              <li
                key={s.name}
                className="oc-surface-recessed flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-3 py-2"
              >
                <span className="font-medium text-fg">{SLOT_LABEL[s.name] ?? s.name}</span>
                <span className="rounded bg-surface px-1.5 py-0.5 font-mono tabular-nums text-muted">
                  {formatBytes(s.bytes)}
                </span>
                {s.volatile ? <span>· 每次执行时实时读取</span> : null}
                {s.redacted ? <span>· 已隐去敏感内容</span> : null}
              </li>
            ),
          )}
        </ul>
      )}
    </div>
  )
}
