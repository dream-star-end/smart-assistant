import type { ClusterOutcome } from "@openclaude/protocol/browser";
import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiError } from "../../lib/api/http";
import type { Project } from "../../lib/taskboard";
import { isTaskboardEnabled } from "../../lib/taskboardFeature";
import type { AuthSession } from "../../lib/types";
import { Button } from "../ui/Button";
import { controlSurfaceClass, Input } from "../ui/Input";
import { Textarea } from "../ui/Textarea";

interface TicketProps {
  auth: AuthSession;
  outcome: ClusterOutcome;
  onLink: (identifier: string) => Promise<boolean>;
  busy?: boolean;
}

// Keep only incomplete create receipts in memory. Closing the detail sheet during
// a POST must not offer a second POST on reopen, or expose a previous owner's ID.
type Receipt = "creating" | "uncertain" | { identifier: string };
interface Owner {
  id: number;
  epoch: number;
  pending: Map<string, Receipt>;
  listeners: Set<() => void>;
}
let nextOwner = 0;
const owners = new WeakMap<AuthSession, Owner>();

function update(owner: Owner, id: string, receipt?: Receipt) {
  if (receipt) owner.pending.set(id, receipt);
  else owner.pending.delete(id);
  for (const listener of owner.listeners) listener();
}

export function ClusterOutcomeTicket(props: TicketProps) {
  const { auth, outcome } = props;
  const epoch = useSyncExternalStore(auth.subscribeAccessGeneration, () => auth.snapshot().epoch);
  if (!isTaskboardEnabled() || outcome.ticket || outcome.state === "closed") return null;
  let owner = owners.get(auth);
  if (!owner || owner.epoch !== epoch) {
    owner = { id: ++nextOwner, epoch, pending: new Map(), listeners: new Set() };
    owners.set(auth, owner);
  }
  return <TicketEditor key={`${owner.id}:${outcome.id}`} {...props} owner={owner} />;
}

const validId = /^[A-Za-z0-9_-]{1,100}$/;

function TicketEditor({ auth, outcome, onLink, busy, owner }: TicketProps & { owner: Owner }) {
  const { id } = outcome;
  const fieldId = useId();
  const [mode, setMode] = useState<"create" | "link" | null>(null);
  const [identifier, setIdentifier] = useState("");
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectId, setProjectId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [draftVersion, setDraftVersion] = useState(outcome.version);
  const [error, setError] = useState("");
  const [linking, setLinking] = useState(false);
  const lock = useRef(false);
  const request = useRef(0);
  const version = useRef(outcome.version);
  const receipt = useSyncExternalStore(
    (fn) => {
      owner.listeners.add(fn);
      return () => {
        owner.listeners.delete(fn);
      };
    },
    () => owner.pending.get(id),
  );

  useLayoutEffect(
    () => () => {
      request.current++;
    },
    [],
  );
  useLayoutEffect(() => {
    version.current = outcome.version;
  }, [outcome.version]);
  const current = (seq: number) => seq === request.current && auth.snapshot().epoch === owner.epoch;
  const blocked = !!busy || linking || receipt === "creating";
  const stale = draftVersion !== outcome.version;
  const canCreate = projectId && title.trim() && description.trim() && acceptance.trim() && !stale;

  async function edit() {
    if (blocked || owner.pending.has(id)) return;
    const seq = ++request.current;
    setError("");
    setMode("create");
    setProjects(null);
    setProjectId("");
    setTitle(outcome.title);
    setDraftVersion(outcome.version);
    setDescription(
      [outcome.summary, outcome.evidence, outcome.nextStep && `下一步：${outcome.nextStep}`]
        .filter(Boolean)
        .join("\n"),
    );
    setAcceptance("按原场景复验，确认问题不再出现，附复验步骤和结果。");
    try {
      const { taskboardApi } = await import("../../lib/taskboard");
      if (!current(seq)) return;
      const options = (await taskboardApi.listProjects(auth)).filter((p) => p.archivedAt == null);
      if (!current(seq)) return;
      setProjects(options);
      if (options.length === 1) setProjectId(options[0].id);
    } catch {
      if (current(seq)) setError("未能读取项目，请重试。");
    }
  }

  async function link(value: string) {
    if (busy || lock.current || !validId.test(value) || auth.snapshot().epoch !== owner.epoch)
      return;
    const seq = ++request.current;
    lock.current = true;
    setLinking(true);
    setError("");
    try {
      if (await onLink(value)) {
        update(owner, id);
        if (current(seq)) setMode(null);
      } else if (current(seq)) setError("关联未完成，请核对任务编号和事件状态。");
    } catch {
      if (current(seq)) setError("未能确认关联结果，请刷新后核对。");
    } finally {
      lock.current = false;
      if (current(seq)) setLinking(false);
    }
  }

  async function create() {
    if (
      blocked ||
      lock.current ||
      !canCreate ||
      owner.pending.has(id) ||
      !projects?.some((p) => p.id === projectId)
    )
      return;
    const seq = ++request.current;
    update(owner, id, "creating");
    setError("");
    let sent = false;
    try {
      const { taskboardApi } = await import("../../lib/taskboard");
      if (!current(seq) || version.current !== draftVersion || !isTaskboardEnabled()) {
        update(owner, id);
        return;
      }
      sent = true;
      const result = await taskboardApi.createTicket(auth, {
        projectId,
        type: "chore",
        status: "backlog",
        title: title.trim(),
        body: `## 影响与证据\n${description.trim()}\n\n## 验收要求\n${acceptance.trim()}\n\n来源：常驻集群 · ${outcome.topic || id} · ${outcome.latestRunId}`,
      });
      const value = result.ticket?.identifier?.trim();
      if (!result.ok || !value || !validId.test(value)) {
        update(owner, id, "uncertain");
        return;
      }
      update(owner, id, { identifier: value });
      if (current(seq) && version.current === draftVersion) await link(value);
    } catch (err) {
      const rejected =
        !sent ||
        (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408);
      update(owner, id, rejected ? undefined : "uncertain");
      if (current(seq) && rejected) setError("未创建任务，请检查项目和创建权限。");
    }
  }

  if (receipt === "creating")
    return <output className="text-meta text-muted">正在创建任务…</output>;
  if (receipt && receipt !== "uncertain")
    return (
      <div className="flex flex-wrap items-center gap-2 text-meta">
        <output className="break-all">
          已创建 {receipt.identifier} · {linking ? "关联中…" : "待关联"}
        </output>
        {!linking && (
          <Button size="sm" disabled={blocked} onClick={() => void link(receipt.identifier)}>
            重试关联
          </Button>
        )}
        {error && (
          <p role="alert" className="text-warning">
            {error}
          </p>
        )}
      </div>
    );

  if (receipt === "uncertain" || mode === "link")
    return (
      <div className="space-y-2 text-meta">
        {receipt === "uncertain" && (
          <p role="alert" className="text-warning">
            创建结果未确认，请先查任务面板。有任务时直接填入编号。
          </p>
        )}
        <label htmlFor={`${fieldId}-identifier`} className="block">
          任务编号
          <Input
            id={`${fieldId}-identifier`}
            inputSize="sm"
            className="mt-1"
            value={identifier}
            placeholder="例如 PROJ-123"
            disabled={blocked}
            onChange={(e) => setIdentifier(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="text-warning">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={blocked || !validId.test(identifier.trim())}
            variant="primary"
            loading={linking}
            onClick={() => void link(identifier.trim())}
          >
            确认关联
          </Button>
          <Button
            size="sm"
            disabled={blocked}
            onClick={() => {
              update(owner, id);
              setMode(null);
              setError("");
            }}
          >
            {receipt ? "已核对，未创建" : "取消"}
          </Button>
        </div>
      </div>
    );

  if (mode !== "create")
    return (
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={blocked}
          onClick={() => {
            setMode("link");
            setError("");
          }}
        >
          关联已有任务
        </Button>
        <Button size="sm" disabled={blocked} onClick={() => void edit()}>
          创建任务
        </Button>
      </div>
    );

  return (
    <div className="min-w-0 space-y-2 text-meta">
      {projects === null && !error && <output className="text-muted">读取项目中…</output>}
      {projects?.length === 0 && <p className="text-muted">请先在任务面板创建项目。</p>}
      {!!projects?.length && (
        <>
          <label className="block">
            所属项目
            <select
              className={`${controlSurfaceClass} mt-1 h-9 min-w-0 px-3`}
              value={projectId}
              disabled={blocked}
              onChange={(e) => setProjectId(e.target.value)}
            >
              <option value="" disabled>
                选择项目
              </option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} · {p.key}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor={`${fieldId}-title`} className="block">
            任务标题
            <Input
              id={`${fieldId}-title`}
              inputSize="sm"
              className="mt-1"
              value={title}
              disabled={blocked}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label htmlFor={`${fieldId}-description`} className="block">
            影响与证据
            <Textarea
              id={`${fieldId}-description`}
              className="mt-1"
              rows={3}
              value={description}
              disabled={blocked}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
          <label htmlFor={`${fieldId}-acceptance`} className="block">
            验收要求
            <Textarea
              id={`${fieldId}-acceptance`}
              className="mt-1"
              rows={2}
              value={acceptance}
              disabled={blocked}
              onChange={(e) => setAcceptance(e.target.value)}
            />
          </label>
          <p className="text-caption text-muted">只创建待办，不会自动开工。</p>
        </>
      )}
      {stale && (
        <p role="alert" className="text-warning">
          事件已有更新，请重新载入后确认。
        </p>
      )}
      {error && (
        <p role="alert" className="text-warning">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {stale || !projects?.length ? (
          <Button
            size="sm"
            disabled={blocked || (projects === null && !error)}
            onClick={() => void edit()}
          >
            重新载入
          </Button>
        ) : (
          <Button
            size="sm"
            disabled={blocked || !canCreate}
            variant="primary"
            onClick={() => void create()}
          >
            创建并关联
          </Button>
        )}
        <Button
          size="sm"
          disabled={blocked}
          onClick={() => {
            request.current++;
            setMode(null);
          }}
        >
          取消
        </Button>
      </div>
    </div>
  );
}
