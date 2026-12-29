import type { MarketplaceCapabilityRef } from "@openclaude/protocol/browser";
import type { MyPublishDraftDetail } from "../../lib/expertLocalApi";
import { validateHumanMeta } from "../../lib/marketplace";
import type {
  MarketplaceAgentPublishInput,
  MarketplaceConnectorPublishInput,
  MarketplaceKind,
  MarketplaceMyPublish,
  MarketplacePublishInput,
} from "../../lib/types";
import { parseJsonObject } from "./CommunityPublishFormParts";
import {
  CONNECTOR_SPEC_TEMPLATE,
  PUBLISH_SLUG_RE,
  PUBLISH_VERSION_RE,
  VETTED_AGENT_TOOLSET_IDS,
  normalizePublishSlug,
  parseCommaTags,
  parseLineList,
  stripSkillFrontmatter,
  suggestNextVersionForSlug,
} from "./publishHelpers";

/**
 * 为纯中文或非 ASCII 名称生成稳定、合法的默认社区标识（如 `agent-k8x2m9` / `skill-p3n7q2`）。
 * 优先使用 ASCII 规范化结果；若结果不足 2 位（例如纯中文标题），按名称内容生成确定性短后缀，
 * 确保普通中文创作者无需手填英文 Slug 也能一次发布成功。
 */
export function resolveAutoPublishSlug(kind: MarketplaceKind, name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  const ascii = normalizePublishSlug(trimmed);
  if (PUBLISH_SLUG_RE.test(ascii)) return ascii;
  let hash = 2166136261;
  for (let i = 0; i < trimmed.length; i += 1) {
    hash ^= trimmed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const suffix = (hash >>> 0).toString(36).padStart(6, "0").slice(0, 6);
  const prefix = kind === "agent" ? "agent" : kind === "skill" ? "skill" : "plugin";
  return ascii ? `${prefix}-${ascii}-${suffix}`.slice(0, 64) : `${prefix}-${suffix}`;
}

export interface PublishAgentPreset {
  /** 对应本地私用专家 id；提供时自动调用 getAgentPersona 回填人设正文。 */
  sourceId?: string;
  slug?: string;
  name?: string;
  displayName?: string;
  description?: string;
  avatarEmoji?: string;
  greeting?: string;
  model?: string;
  toolsets?: string[];
  skillDeps?: string[];
  persona?: string;
  tags?: string[];
  category?: string;
  useCases?: string[];
  outcomeExamples?: string[];
  humanMd?: string;
}

export interface PublishSkillPreset {
  /** 对应本地技能名；提供时自动调用 api.getSkill 回填正文与描述。 */
  sourceSkillName?: string;
  slug?: string;
  name?: string;
  description?: string;
  body?: string;
  tags?: string[];
  category?: string;
  useCases?: string[];
  outcomeExamples?: string[];
  humanMd?: string;
}

export interface PublishConnectorPreset {
  slug?: string;
  version?: string;
  spec?: Record<string, unknown>;
  securityDecision?: Record<string, unknown>;
  tags?: string[];
  category?: string;
  useCases?: string[];
  outcomeExamples?: string[];
  humanMd?: string;
}

export interface PublishFormState {
  name: string;
  slug: string;
  slugManuallyEdited: boolean;
  version: string;
  versionManuallyEdited: boolean;
  description: string;
  tagsText: string;
  category: string;
  useCasesText: string;
  outcomeExamplesText: string;
  humanMd: string;
  showOptional: boolean;
  model: string;
  toolsets: string[];
  persona: string;
  displayName: string;
  avatarEmoji: string;
  greeting: string;
  skillDepsText: string;
  preservedPluginCapabilities: MarketplaceCapabilityRef[];
  selectedImportAgentId: string;
  skillBody: string;
  extraSkillFiles: Array<{ path: string; content: string }>;
  selectedImportSkillName: string;
  specText: string;
  securityDecisionText: string;
}

export function createEmptyFormState(): PublishFormState {
  return {
    name: "",
    slug: "",
    slugManuallyEdited: false,
    version: "1.0.0",
    versionManuallyEdited: false,
    description: "",
    tagsText: "",
    category: "",
    useCasesText: "",
    outcomeExamplesText: "",
    humanMd: "",
    showOptional: false,
    model: "",
    toolsets: ["core"],
    persona: "",
    displayName: "",
    avatarEmoji: "",
    greeting: "",
    skillDepsText: "",
    preservedPluginCapabilities: [],
    selectedImportAgentId: "",
    skillBody: "",
    extraSkillFiles: [],
    selectedImportSkillName: "",
    specText: "",
    securityDecisionText: "",
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function parseCapabilities(value: unknown): MarketplaceCapabilityRef[] {
  if (!Array.isArray(value)) return [];
  const out: MarketplaceCapabilityRef[] = [];
  for (const raw of value) {
    const obj = asRecord(raw);
    if (!obj) continue;
    if (
      (obj.kind === "skill" || obj.kind === "plugin") &&
      typeof obj.slug === "string" &&
      obj.slug.trim()
    ) {
      out.push({
        kind: obj.kind,
        slug: obj.slug.trim(),
        optional: typeof obj.optional === "boolean" ? obj.optional : false,
      });
    }
  }
  return out;
}

export function draftToFormPatch(
  draft: MyPublishDraftDetail,
  existingPublishes?: readonly MarketplaceMyPublish[],
): Partial<PublishFormState> {
  const nextSlug = normalizePublishSlug(draft.slug);
  const outcomes = draft.outcomeExamples ?? [];
  const hmd = draft.humanMd ?? "";
  const patch: Partial<PublishFormState> = {
    slug: nextSlug,
    slugManuallyEdited: true,
    name: draft.name || nextSlug,
    description: draft.description || "",
    tagsText: (draft.tags ?? []).join(", "),
    category: draft.category ?? "",
    useCasesText: (draft.useCases ?? []).join("\n"),
    outcomeExamplesText: outcomes.join("\n"),
    humanMd: hmd,
    showOptional: outcomes.length > 0 || hmd.trim().length > 0,
    version: suggestNextVersionForSlug(nextSlug, existingPublishes, draft.version),
    versionManuallyEdited: false,
  };

  if (draft.kind === "agent") {
    let manifestObj = asRecord(draft.manifest);
    if (!manifestObj && draft.rawArtifact) {
      try {
        manifestObj = asRecord(JSON.parse(draft.rawArtifact));
      } catch {
        manifestObj = null;
      }
    }
    if (manifestObj) {
      if (typeof manifestObj.model === "string") patch.model = manifestObj.model;
      const rawTools = asStringArray(manifestObj.toolsets).filter((t) =>
        VETTED_AGENT_TOOLSET_IDS.has(t),
      );
      patch.toolsets = rawTools.length > 0 ? rawTools : ["core"];
      if (typeof manifestObj.persona === "string") patch.persona = manifestObj.persona;
      if (typeof manifestObj.displayName === "string") patch.displayName = manifestObj.displayName;
      if (typeof manifestObj.avatarEmoji === "string") patch.avatarEmoji = manifestObj.avatarEmoji;
      if (typeof manifestObj.greeting === "string") patch.greeting = manifestObj.greeting;
      const caps = parseCapabilities(manifestObj.capabilities);
      patch.preservedPluginCapabilities = caps.filter((c) => c.kind === "plugin");
      const skillSlugs = [
        ...asStringArray(manifestObj.skillDeps),
        ...caps.filter((c) => c.kind === "skill").map((c) => c.slug),
      ];
      patch.skillDepsText = [...new Set(skillSlugs)].join(", ");
    }
  } else if (draft.kind === "skill") {
    patch.skillBody = stripSkillFrontmatter(draft.rawSkillMd ?? draft.rawArtifact ?? "");
    patch.extraSkillFiles =
      draft.rawBundle && typeof draft.rawBundle === "object"
        ? Object.entries(draft.rawBundle).map(([path, content]) => ({ path, content }))
        : [];
  } else if (draft.kind === "connector") {
    try {
      patch.specText = JSON.stringify(JSON.parse(draft.rawArtifact), null, 2);
    } catch {
      patch.specText = draft.rawArtifact || "";
    }
    const decision = asRecord(draft.manifest)?.proposedSecurityDecision;
    patch.securityDecisionText = JSON.stringify(
      decision && typeof decision === "object" ? decision : CONNECTOR_SPEC_TEMPLATE.securityDecision,
      null,
      2,
    );
  }
  return patch;
}

function buildPresetSharedFields(preset: {
  tags?: readonly string[];
  category?: string;
  useCases?: readonly string[];
  outcomeExamples?: readonly string[];
  humanMd?: string;
}) {
  const outcomes = preset.outcomeExamples ?? [];
  const hmd = preset.humanMd ?? "";
  return {
    tagsText: (preset.tags ?? []).join(", "),
    category: preset.category || "",
    useCasesText: (preset.useCases ?? []).join("\n"),
    outcomeExamplesText: outcomes.join("\n"),
    humanMd: hmd,
    showOptional: outcomes.length > 0 || hmd.trim().length > 0,
  };
}

function buildAgentPresetState(
  initialAgent: PublishAgentPreset,
  existingPublishes?: readonly MarketplaceMyPublish[],
): PublishFormState {
  const explicitSlug = normalizePublishSlug(initialAgent.slug || initialAgent.sourceId || "");
  const fallbackName = initialAgent.name || initialAgent.displayName || "";
  const derivedSlug = explicitSlug || resolveAutoPublishSlug("agent", fallbackName);
  const presetTools = (initialAgent.toolsets ?? []).filter((t) => VETTED_AGENT_TOOLSET_IDS.has(t));
  return {
    ...createEmptyFormState(),
    ...buildPresetSharedFields(initialAgent),
    slug: derivedSlug,
    slugManuallyEdited: Boolean(explicitSlug),
    name: fallbackName || derivedSlug,
    displayName: initialAgent.displayName || initialAgent.name || "",
    description: initialAgent.description || "",
    avatarEmoji: initialAgent.avatarEmoji || "",
    greeting: initialAgent.greeting || "",
    model: initialAgent.model || "",
    toolsets: presetTools.length > 0 ? presetTools : ["core"],
    skillDepsText: (initialAgent.skillDeps ?? []).join(", "),
    persona: initialAgent.persona || "",
    version: suggestNextVersionForSlug(derivedSlug, existingPublishes),
    selectedImportAgentId: initialAgent.sourceId ?? "",
  };
}

function buildSkillPresetState(
  initialSkill: PublishSkillPreset,
  existingPublishes?: readonly MarketplaceMyPublish[],
): PublishFormState {
  const explicitSlug = normalizePublishSlug(initialSkill.slug || initialSkill.sourceSkillName || "");
  const derivedSlug = explicitSlug || resolveAutoPublishSlug("skill", initialSkill.name || "");
  const outcomes = initialSkill.outcomeExamples ?? [];
  const hmd = initialSkill.humanMd ?? "";
  return {
    ...createEmptyFormState(),
    slug: derivedSlug,
    slugManuallyEdited: Boolean(explicitSlug),
    name: initialSkill.name || initialSkill.sourceSkillName || derivedSlug,
    description: initialSkill.description || "",
    skillBody: initialSkill.body || "",
    tagsText: (initialSkill.tags ?? []).join(", "),
    category: initialSkill.category || "",
    useCasesText: (initialSkill.useCases ?? []).join("\n"),
    outcomeExamplesText: outcomes.join("\n"),
    humanMd: hmd,
    showOptional: outcomes.length > 0 || hmd.trim().length > 0,
    version: suggestNextVersionForSlug(derivedSlug, existingPublishes),
    selectedImportSkillName: initialSkill.sourceSkillName ?? "",
  };
}

function buildConnectorPresetState(
  initialConnector: PublishConnectorPreset,
  existingPublishes?: readonly MarketplaceMyPublish[],
): PublishFormState {
  const specObj = initialConnector.spec;
  const specSlug =
    initialConnector.slug || (specObj && typeof specObj.id === "string" ? specObj.id : "");
  const derivedSlug = normalizePublishSlug(specSlug);
  const outcomes = initialConnector.outcomeExamples ?? [];
  const hmd = initialConnector.humanMd ?? "";
  return {
    ...createEmptyFormState(),
    slug: derivedSlug,
    version:
      initialConnector.version || suggestNextVersionForSlug(derivedSlug, existingPublishes),
    specText: specObj ? JSON.stringify(specObj, null, 2) : "",
    securityDecisionText: initialConnector.securityDecision
      ? JSON.stringify(initialConnector.securityDecision, null, 2)
      : "",
    tagsText: (initialConnector.tags ?? []).join(", "),
    category: initialConnector.category || "",
    useCasesText: (initialConnector.useCases ?? []).join("\n"),
    outcomeExamplesText: outcomes.join("\n"),
    humanMd: hmd,
    showOptional: outcomes.length > 0 || hmd.trim().length > 0,
  };
}

export function buildPresetFormState(params: {
  kind: MarketplaceKind;
  initialAgent?: PublishAgentPreset | null;
  initialSkill?: PublishSkillPreset | null;
  initialConnector?: PublishConnectorPreset | null;
  existingPublishes?: readonly MarketplaceMyPublish[];
}): PublishFormState {
  const { kind, initialAgent, initialSkill, initialConnector, existingPublishes } = params;
  if (kind === "agent" && initialAgent) {
    return buildAgentPresetState(initialAgent, existingPublishes);
  }
  if (kind === "skill" && initialSkill) {
    return buildSkillPresetState(initialSkill, existingPublishes);
  }
  if (kind === "connector" && initialConnector) {
    return buildConnectorPresetState(initialConnector, existingPublishes);
  }
  return createEmptyFormState();
}

export type BuiltPublishPayload =
  | { ok: false; error: string }
  | { ok: true; kind: "agent"; payload: MarketplaceAgentPublishInput }
  | { ok: true; kind: "skill"; payload: MarketplacePublishInput }
  | { ok: true; kind: "connector"; payload: MarketplaceConnectorPublishInput };

type SharedHumanMeta = {
  category: string;
  useCases: string[];
  outcomeExamples?: string[];
  humanMd?: string;
};

function resolveValidatedSlug(kind: "agent" | "skill", form: PublishFormState): string {
  const rawSlug = normalizePublishSlug(form.slug);
  if (PUBLISH_SLUG_RE.test(rawSlug)) return rawSlug;
  if (!form.slugManuallyEdited || !form.slug.trim()) {
    return resolveAutoPublishSlug(kind, form.name);
  }
  return rawSlug;
}

function buildAgentPublishPayload(
  form: PublishFormState,
  trimmedVersion: string,
  tags: string[],
  sharedHumanMeta: SharedHumanMeta,
): BuiltPublishPayload {
  const normalizedSlug = resolveValidatedSlug("agent", form);
  if (!PUBLISH_SLUG_RE.test(normalizedSlug)) {
    return { ok: false, error: "唯一标识须为 2–64 位小写字母、数字或连字符（如 weekly-report-agent）" };
  }
  if (!form.name.trim() || !form.description.trim()) {
    return { ok: false, error: "请填写完整的专家名称与简介" };
  }
  if (!form.model.trim()) return { ok: false, error: "请选择专家使用的模型" };
  if (form.toolsets.length === 0) return { ok: false, error: "请至少勾选 1 个允许使用的能力" };
  if (!form.persona.trim()) return { ok: false, error: "请填写专家角色说明" };

  const skillDeps = parseCommaTags(form.skillDepsText, 32)
    .map(normalizePublishSlug)
    .filter(Boolean);
  return {
    ok: true,
    kind: "agent",
    payload: {
      slug: normalizedSlug,
      version: trimmedVersion,
      name: form.name.trim(),
      description: form.description.trim(),
      tags,
      model: form.model.trim(),
      toolsets: [...form.toolsets],
      capabilities: [
        ...skillDeps.map((depSlug) => ({ kind: "skill" as const, slug: depSlug, optional: false })),
        ...form.preservedPluginCapabilities,
      ],
      skillDeps,
      persona: form.persona.trim(),
      ...(form.displayName.trim() ? { displayName: form.displayName.trim() } : {}),
      ...(form.avatarEmoji.trim() ? { avatarEmoji: form.avatarEmoji.trim() } : {}),
      ...(form.greeting.trim() ? { greeting: form.greeting.trim() } : {}),
      ...sharedHumanMeta,
    },
  };
}

function buildSkillPublishPayload(
  form: PublishFormState,
  trimmedVersion: string,
  tags: string[],
  sharedHumanMeta: SharedHumanMeta,
): BuiltPublishPayload {
  const normalizedSlug = resolveValidatedSlug("skill", form);
  if (!PUBLISH_SLUG_RE.test(normalizedSlug)) {
    return { ok: false, error: "唯一标识须为 2–64 位小写字母、数字或连字符（如 weekly-summary）" };
  }
  if (!form.name.trim() || !form.description.trim() || !form.skillBody.trim()) {
    return { ok: false, error: "请填写完整的技能名称、简介与正文" };
  }
  return {
    ok: true,
    kind: "skill",
    payload: {
      slug: normalizedSlug,
      version: trimmedVersion,
      name: form.name.trim(),
      description: form.description.trim(),
      body: form.skillBody.trim(),
      tags,
      ...(form.extraSkillFiles.length > 0 ? { files: form.extraSkillFiles } : {}),
      ...sharedHumanMeta,
    },
  };
}

function buildConnectorPublishPayload(
  form: PublishFormState,
  trimmedVersion: string,
  tags: string[],
  sharedHumanMeta: SharedHumanMeta,
): BuiltPublishPayload {
  const specState = parseJsonObject(form.specText, "ConnectorSpec");
  if (specState.empty || specState.error || !specState.value) {
    return { ok: false, error: specState.error ?? "请填写合法的 ConnectorSpec JSON" };
  }
  const decisionState = parseJsonObject(form.securityDecisionText, "SecurityDecision");
  if (decisionState.empty || decisionState.error || !decisionState.value) {
    return { ok: false, error: decisionState.error ?? "请填写合法的 SecurityDecision JSON" };
  }
  const specId = typeof specState.value.id === "string" ? specState.value.id.trim() : "";
  if (!PUBLISH_SLUG_RE.test(specId)) {
    return { ok: false, error: "ConnectorSpec 中的 id 字段须为 2–64 位小写字母、数字或连字符" };
  }
  return {
    ok: true,
    kind: "connector",
    payload: {
      version: trimmedVersion,
      spec: specState.value,
      securityDecision: decisionState.value,
      tags: tags.length > 0 ? tags : ["插件"],
      ...sharedHumanMeta,
    },
  };
}

export function validateAndBuildPublishPayload(
  kind: MarketplaceKind,
  form: PublishFormState,
): BuiltPublishPayload {
  const trimmedVersion = form.version.trim();
  if (!PUBLISH_VERSION_RE.test(trimmedVersion)) {
    return { ok: false, error: "版本号须为 x.y.z 格式（例如 1.0.0）" };
  }

  const useCases = parseLineList(form.useCasesText);
  const outcomeExamples = parseLineList(form.outcomeExamplesText);
  const humanMetaErr = validateHumanMeta({
    category: form.category,
    useCases,
    outcomeExamples,
    humanMd: form.humanMd,
  });
  if (humanMetaErr) return { ok: false, error: humanMetaErr };

  const tags = parseCommaTags(form.tagsText);
  const trimmedHumanMd = form.humanMd.trim();
  const sharedHumanMeta: SharedHumanMeta = {
    category: form.category,
    useCases,
    ...(outcomeExamples.length > 0 ? { outcomeExamples } : {}),
    ...(trimmedHumanMd ? { humanMd: trimmedHumanMd } : {}),
  };

  if (kind === "agent") {
    return buildAgentPublishPayload(form, trimmedVersion, tags, sharedHumanMeta);
  }
  if (kind === "skill") {
    return buildSkillPublishPayload(form, trimmedVersion, tags, sharedHumanMeta);
  }
  return buildConnectorPublishPayload(form, trimmedVersion, tags, sharedHumanMeta);
}
