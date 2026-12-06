import { isMarketplaceCategoryId } from "@openclaude/protocol/browser";
import { useEffect, useState } from "react";
import { api } from "../../../lib/api";
import { suggestSlug } from "../../../lib/marketplace";
import type { AuthSession, PublicModel, SkillSummary } from "../../../lib/types";
import {
  AGENT_ID,
  AGENT_MODEL_AUTO_VALUE,
  type AgentDraft,
  CONNECTOR_ID,
  type ConnectorDraft,
  type DraftApi,
  type FormError,
  type JsonParse,
  type MissingFieldItem,
  type PublishKind,
  SKILL_ID,
  SLUG_HINT,
  SLUG_RE,
  type SkillDraft,
  VERSION_HINT,
  VERSION_RE,
  metaFieldError,
} from "./types";

const IMPORT_OVERWRITES = [
  "name",
  "slug",
  "description",
  "tags",
  "body",
  "files",
  "benchmark",
] as const satisfies readonly (keyof SkillDraft)[];

export function usePublishSources({
  auth,
  kind,
  seedAgent,
}: {
  auth: AuthSession;
  kind: PublishKind;
  seedAgent: DraftApi<AgentDraft>["seed"];
}) {
  const [mySkills, setMySkills] = useState<SkillSummary[]>([]);
  const [skillsFailed, setSkillsFailed] = useState(false);
  const [skillsReload, setSkillsReload] = useState(0);

  const [models, setModels] = useState<PublicModel[]>([]);
  const [modelsState, setModelsState] = useState<"loading" | "ready" | "error">("loading");
  const [installedCapabilities, setInstalledCapabilities] = useState<
    Array<{ kind: "skill" | "plugin"; slug: string; name: string }>
  >([]);
  const [capState, setCapState] = useState<"loading" | "ready" | "error">("loading");
  const [agentDataReload, setAgentDataReload] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: skillsReload 仅作为重试触发器
  useEffect(() => {
    let alive = true;
    setSkillsFailed(false);
    api
      .listSkills(auth)
      .then((s) => alive && setMySkills(s.filter((x) => x.writable !== false)))
      .catch(() => alive && setSkillsFailed(true));
    return () => {
      alive = false;
    };
  }, [auth, skillsReload]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: agentDataReload 仅作为重试触发器
  useEffect(() => {
    if (kind !== "agent") return;
    let alive = true;
    setModelsState("loading");
    setCapState("loading");
    api
      .getPublicModels(auth)
      .then(({ models: ms }) => {
        if (!alive) return;
        setModels(ms);
        setModelsState("ready");
        seedAgent((cur) => (cur.model ? {} : { model: AGENT_MODEL_AUTO_VALUE }));
      })
      .catch(() => alive && setModelsState("error"));
    Promise.all([
      api.listMarketplaceInstalled(auth),
      api.getDeclarativeManagement(auth).catch(() => ({ connectors: [], connections: [] })),
    ])
      .then(([rows, management]) => {
        if (!alive) return;
        const capabilities = new Map<
          string,
          { kind: "skill" | "plugin"; slug: string; name: string }
        >();
        for (const row of rows) {
          if ((row.kind !== "skill" && row.kind !== "connector") || row.listingState !== "active") {
            continue;
          }
          const item = {
            kind: row.kind === "connector" ? ("plugin" as const) : ("skill" as const),
            slug: row.slug,
            name: row.name,
          };
          capabilities.set(`${item.kind}:${item.slug}`, item);
        }
        for (const row of management.connectors) {
          if (row.installation !== "default" || !row.official || !row.available) continue;
          capabilities.set(`plugin:${row.slug}`, {
            kind: "plugin",
            slug: row.slug,
            name: row.label,
          });
        }
        setInstalledCapabilities([...capabilities.values()]);
        setCapState("ready");
      })
      .catch(() => alive && setCapState("error"));
    return () => {
      alive = false;
    };
  }, [auth, kind, agentDataReload, seedAgent]);

  return {
    mySkills,
    skillsFailed,
    reloadSkills: () => setSkillsReload((n) => n + 1),
    models,
    modelsState,
    installedCapabilities,
    capState,
    reloadAgentData: () => setAgentDataReload((n) => n + 1),
  };
}

export async function runSkillImport({
  auth,
  sk,
  skill,
  confirmOverwrite,
  setImporting,
  setImportNote,
  onClearError,
}: {
  auth: AuthSession;
  sk: SkillSummary;
  skill: DraftApi<SkillDraft>;
  confirmOverwrite: (name: string) => Promise<boolean>;
  setImporting: (name: string | null) => void;
  setImportNote: (note: { tone: "info" | "warning"; text: string } | null) => void;
  onClearError: () => void;
}) {
  const shownName = sk.name;
  if (skill.isDirty(IMPORT_OVERWRITES)) {
    const go = await confirmOverwrite(shownName);
    if (!go) return;
  }
  setImporting(sk.name);
  setImportNote(null);
  onClearError();
  skill.set({
    name: sk.name,
    slug: suggestSlug(sk.name),
    slugTouched: false,
    description: sk.description ?? "",
    tags: (sk.tags ?? []).join(", "),
    files: [],
    benchmark: null,
  });
  let loadedCount = 0;
  let failedCount = 0;
  try {
    const detail = await api.getSkill(auth, sk.name);
    const auxPaths = (detail.files ?? [])
      .filter(
        (f) =>
          f !== "SKILL.md" &&
          !f.startsWith("history/") &&
          ["references/", "assets/", "evals/", "scripts/"].some((p) => f.startsWith(p)),
      )
      .slice(0, 20);
    const loaded: Array<{ path: string; content: string }> = [];
    const skippedBinary: string[] = [];
    const skippedTruncated: string[] = [];
    for (const path of auxPaths) {
      try {
        const r = await api.getSkillFile(auth, sk.name, path);
        if (r.isBinary) {
          skippedBinary.push(path);
          continue;
        }
        if (r.truncated) {
          skippedTruncated.push(path);
          continue;
        }
        if (path === "evals/evals.json") {
          try {
            const parsed = JSON.parse(r.content) as { autoRegression?: boolean };
            parsed.autoRegression = undefined;
            loaded.push({ path, content: `${JSON.stringify(parsed, null, 2)}\n` });
            continue;
          } catch {
            /* 原样携带 */
          }
        }
        loaded.push({ path, content: r.content });
      } catch {
        failedCount += 1;
      }
    }
    loadedCount = loaded.length;
    skill.set({ body: detail.body ?? "", files: loaded });
    const warnings: string[] = [];
    if (skippedBinary.length > 0) {
      warnings.push(`已跳过 ${skippedBinary.length} 个二进制文件（${skippedBinary.join("、")}）`);
    }
    if (skippedTruncated.length > 0) {
      warnings.push(`已跳过 ${skippedTruncated.length} 个超长截断文件（${skippedTruncated.join("、")}）`);
    }
    if (failedCount > 0) {
      warnings.push(`有 ${failedCount} 个文件读取失败`);
    }
    try {
      const ev = await api.getSkillEvals(auth, sk.name);
      const b = ev.lastRun?.benchmark;
      if (b && b.passRate?.with !== undefined && b.passRate?.without !== undefined) {
        skill.set({
          benchmark: {
            withPassRate: b.passRate.with,
            withoutPassRate: b.passRate.without,
            cases: Math.max(1, Math.min(5, ev.evals?.cases?.length ?? 1)),
          },
        });
      }
    } catch {
      /* 无评测数据就不带 */
    }
    setImportNote(
      warnings.length > 0
        ? {
            tone: "warning",
            text: `已导入 SKILL.md 与 ${loadedCount} 个附属文件；${warnings.join("，")}，请确认是否需要手动处理。`,
          }
        : { tone: "info", text: `已导入 SKILL.md 与 ${loadedCount} 个附属文件。` },
    );
    setImporting(null);
    return;
  } catch {
    setImportNote({
      tone: "warning",
      text: `「${shownName}」的正文没能读到，请手动填写技能正文。`,
    });
    setImporting(null);
    return;
  }
}

export function computeMissingFields(
  kind: PublishKind,
  skill: SkillDraft,
  agent: AgentDraft,
  connector: ConnectorDraft,
  connectorSpec: JsonParse,
  connectorDecision: JsonParse,
): MissingFieldItem[] {
  const items: MissingFieldItem[] = [];
  if (kind === "skill") {
    if (!skill.name.trim()) items.push({ label: "显示名称", step: 1, fieldId: SKILL_ID.name });
    if (!skill.description.trim())
      items.push({ label: "一句话简介", step: 1, fieldId: SKILL_ID.description });
    if (!isMarketplaceCategoryId(skill.meta.category))
      items.push({ label: "分类", step: 1, fieldId: `${SKILL_ID.meta}-category` });
    if (!SLUG_RE.test(skill.slug))
      items.push({ label: "标识 slug", step: 1, fieldId: SKILL_ID.slug, expandAdvanced: true });
    if (!VERSION_RE.test(skill.version))
      items.push({ label: "版本号", step: 1, fieldId: SKILL_ID.version, expandAdvanced: true });
    if (!skill.body.trim()) items.push({ label: "技能正文", step: 2, fieldId: SKILL_ID.body });
    if (skill.meta.useCases.every((s) => !s.trim()))
      items.push({ label: "适用场景", step: 3, fieldId: `${SKILL_ID.meta}-usecase-0` });
  } else if (kind === "agent") {
    if (!agent.name.trim()) items.push({ label: "专家名称", step: 1, fieldId: AGENT_ID.name });
    if (!agent.description.trim())
      items.push({ label: "一句话简介", step: 1, fieldId: AGENT_ID.description });
    if (!isMarketplaceCategoryId(agent.meta.category))
      items.push({ label: "分类", step: 1, fieldId: `${AGENT_ID.meta}-category` });
    if (!SLUG_RE.test(agent.slug))
      items.push({ label: "标识 slug", step: 1, fieldId: AGENT_ID.slug, expandAdvanced: true });
    if (!VERSION_RE.test(agent.version))
      items.push({ label: "版本号", step: 1, fieldId: AGENT_ID.version, expandAdvanced: true });
    if (!agent.model) items.push({ label: "推荐模型", step: 2, fieldId: AGENT_ID.model });
    if (agent.toolsets.length === 0)
      items.push({ label: "工具权限", step: 2, fieldId: AGENT_ID.toolsets });
    if (!agent.persona.trim()) items.push({ label: "人设提示词", step: 2, fieldId: AGENT_ID.persona });
    if (agent.meta.useCases.every((s) => !s.trim()))
      items.push({ label: "适用场景", step: 3, fieldId: `${AGENT_ID.meta}-usecase-0` });
  } else {
    if (!isMarketplaceCategoryId(connector.meta.category))
      items.push({ label: "分类", step: 1, fieldId: `${CONNECTOR_ID.meta}-category` });
    if (!VERSION_RE.test(connector.version))
      items.push({
        label: "版本号",
        step: 1,
        fieldId: CONNECTOR_ID.version,
        expandAdvanced: true,
      });
    if (connectorSpec.state !== "ok")
      items.push({ label: "ConnectorSpec", step: 2, fieldId: CONNECTOR_ID.spec });
    if (connectorDecision.state !== "ok")
      items.push({ label: "SecurityDecision", step: 2, fieldId: CONNECTOR_ID.decision });
    if (connector.meta.useCases.every((s) => !s.trim()))
      items.push({ label: "适用场景", step: 3, fieldId: `${CONNECTOR_ID.meta}-usecase-0` });
  }
  return items;
}

export function validatePublishDraft(
  kind: PublishKind,
  skill: SkillDraft,
  agent: AgentDraft,
  connector: ConnectorDraft,
  connectorSpec: JsonParse,
  connectorDecision: JsonParse,
): FormError | null {
  if (kind === "skill") {
    if (!skill.name.trim()) return { field: SKILL_ID.name, step: 1, message: "请填写显示名称" };
    if (!skill.description.trim())
      return { field: SKILL_ID.description, step: 1, message: "请填写一句话简介" };
    if (!SLUG_RE.test(skill.slug))
      return {
        field: SKILL_ID.slug,
        step: 1,
        expandAdvanced: true,
        message: `标识须为${SLUG_HINT}`,
      };
    if (!VERSION_RE.test(skill.version))
      return {
        field: SKILL_ID.version,
        step: 1,
        expandAdvanced: true,
        message: `版本号须为${VERSION_HINT}`,
      };
    if (!isMarketplaceCategoryId(skill.meta.category)) return metaFieldError(skill.meta, SKILL_ID.meta);
    if (!skill.body.trim()) return { field: SKILL_ID.body, step: 2, message: "请填写技能正文" };
    return metaFieldError(skill.meta, SKILL_ID.meta);
  }
  if (kind === "agent") {
    if (!agent.name.trim()) return { field: AGENT_ID.name, step: 1, message: "请填写专家名称" };
    if (!agent.description.trim())
      return { field: AGENT_ID.description, step: 1, message: "请填写一句话简介" };
    if (!SLUG_RE.test(agent.slug))
      return {
        field: AGENT_ID.slug,
        step: 1,
        expandAdvanced: true,
        message: `标识须为${SLUG_HINT}`,
      };
    if (!VERSION_RE.test(agent.version))
      return {
        field: AGENT_ID.version,
        step: 1,
        expandAdvanced: true,
        message: `版本号须为${VERSION_HINT}`,
      };
    if (!isMarketplaceCategoryId(agent.meta.category)) return metaFieldError(agent.meta, AGENT_ID.meta);
    if (!agent.model) return { field: AGENT_ID.model, step: 2, message: "请选择推荐模型" };
    if (agent.toolsets.length === 0)
      return { field: AGENT_ID.toolsets, step: 2, message: "请至少选择一个工具权限" };
    if (!agent.persona.trim())
      return { field: AGENT_ID.persona, step: 2, message: "请填写人设（它决定专家的行为方式）" };
    return metaFieldError(agent.meta, AGENT_ID.meta);
  }
  if (!VERSION_RE.test(connector.version))
    return {
      field: CONNECTOR_ID.version,
      step: 1,
      expandAdvanced: true,
      message: `版本号须为${VERSION_HINT}`,
    };
  if (!isMarketplaceCategoryId(connector.meta.category))
    return metaFieldError(connector.meta, CONNECTOR_ID.meta);
  if (connectorSpec.state !== "ok")
    return {
      field: CONNECTOR_ID.spec,
      step: 2,
      message: connectorSpec.state === "empty" ? "请填写 ConnectorSpec JSON" : connectorSpec.message,
    };
  if (connectorDecision.state !== "ok")
    return {
      field: CONNECTOR_ID.decision,
      step: 2,
      message:
        connectorDecision.state === "empty"
          ? "请填写安全决策 JSON"
          : connectorDecision.message,
    };
  return metaFieldError(connector.meta, CONNECTOR_ID.meta);
}
