import { SWARM_PLAYBOOK_CATALOG } from "@openclaude/protocol/browser";
import { describe, expect, test } from "vitest";
import {
  EXPERT_CATALOG,
  EXPERT_CATEGORIES,
  EXPERT_SCENARIOS,
  EXPERT_TEAMS,
  EXPERT_TEAM_EXECUTION_MODE_LABELS,
  buildExpertTeamWirePayload,
  normalizeExpertCategory,
  resolveAvailableExpertTeams,
  resolveExpertAvatarUrl,
  resolveExpertMeta,
  resolveExpertTeam,
} from "./expertCatalog";

describe("expertCatalog", () => {
  test("includes all 17 real backend-seeded experts and zero ghost presets", () => {
    const originalExperts: Array<[string, string, string]> = [
      ["main", "全能助手", "全能搭档"],
      ["coding-assistant", "编程专家", "代码匠"],
      ["research-assistant", "科研专家", "学术通"],
      ["office-assistant", "办公专家", "效率官"],
      ["general-assistant", "通用专家", "灵感手"],
    ];
    const newExperts: Array<[string, string]> = [
      ["security-architect", "架构与安全审计专家"],
      ["frontend-site-builder", "前端设计与建站专家"],
      ["product-manager", "产品经理专家"],
      ["data-bi-analyst", "数据分析与 BI 专家"],
      ["business-research-analyst", "商业研报与投研分析师"],
      ["qa-automation-engineer", "测试与自动化 QA 专家"],
      ["growth-marketing-expert", "增长与内容营销专家"],
      ["contract-compliance-reviewer", "合同与合规审阅助手"],
      ["deep-writer-knowledge", "深度写作与知识整理专家"],
      ["studio-director", "媒体导演专家"],
      ["studio-editor", "媒体剪辑专家"],
      ["platform-admin-ops", "平台运维专家"],
    ];

    const slugs = EXPERT_CATALOG.map((e) => e.slug);
    expect(slugs).toEqual([
      ...originalExperts.map(([slug]) => slug),
      ...newExperts.map(([slug]) => slug),
    ]);
    expect(EXPERT_CATALOG).toHaveLength(17);

    // Retired ghost presets without backend seeds must never exist in EXPERT_CATALOG
    expect(slugs).not.toContain("auditor");
    expect(slugs).not.toContain("explorer");
    expect(slugs).not.toContain("personal-butler");

    for (const [slug, displayName, nickname] of originalExperts) {
      const meta = resolveExpertMeta(slug);
      expect(meta.displayName).toBe(displayName);
      expect(meta.nickname).toBe(nickname);
      expect(meta.avatarUrl).toBe(`/assets/experts/${slug}.webp`);
      expect(meta.capabilities.length).toBeGreaterThanOrEqual(3);
      expect(meta.samplePrompts).toHaveLength(3);
      expect(meta.fallbackGradient).toContain("linear-gradient(");
    }

    for (const [slug, displayName] of newExperts) {
      const meta = resolveExpertMeta(slug);
      expect(meta.displayName).toBe(displayName);
      expect(meta.avatarUrl).toBe("");
      expect(meta.avatarEmoji?.trim().length).toBeGreaterThan(0);
      expect(meta.tagline.trim().length).toBeGreaterThan(6);
      expect(meta.description.trim().length).toBeGreaterThan(15);
      expect(meta.capabilities.length).toBeGreaterThanOrEqual(3);
      expect(meta.samplePrompts).toHaveLength(3);
      expect(meta.fallbackGradient).toContain("linear-gradient(");
    }

    const studioEditor = resolveExpertMeta("studio-editor");
    expect(studioEditor.nickname).toBe("精剪操盘手");
    expect(studioEditor.avatarEmoji).toBe("✂️");
    expect(studioEditor.category).toBe("daily-tools");
    expect(studioEditor.accentTone).toBe("teal");

    const adminOps = resolveExpertMeta("platform-admin-ops");
    expect(adminOps.nickname).toBe("运维总管");
    expect(adminOps.avatarEmoji).toBe("🛠️");
    expect(adminOps.category).toBe("daily-tools");
    expect(adminOps.accentTone).toBe("amber");
  });

  test("unifies 12 expert teams aligned 1:1 with protocol SWARM_PLAYBOOK_CATALOG and valid wire payloads", () => {
    const knownSlugs = new Set(EXPERT_CATALOG.map((e) => e.slug));
    expect(EXPERT_TEAMS.map((t) => t.id)).toEqual([
      "team-engineering",
      "team-review",
      "team-ship-site",
      "team-research",
      "team-paper-revise",
      "team-controlled-exp",
      "team-scientific-audit",
      "team-council-review",
      "team-office",
      "team-product-discovery",
      "team-growth-launch",
      "team-data-diagnosis",
    ]);

    const byId = Object.fromEntries(EXPERT_TEAMS.map((t) => [t.id, t]));

    // Every canonical protocol playbook maps 1:1 to a unified expert team with zero metadata drift
    for (const entry of SWARM_PLAYBOOK_CATALOG) {
      const team = byId[entry.expertTeamId];
      expect(team, `missing expert team for playbook ${entry.id}`).toBeDefined();
      expect(team.playbookId).toBe(entry.id);
      expect(team.executionMode).toBe(entry.executionMode);
      expect(team.collabMode).toBe("swarm");
      expect(team.roles).toEqual(entry.roles);
      expect(team.readOnlyRoles).toEqual(entry.readOnlyRoles);
      expect(team.guardrailSummary).toBe(entry.guardrailSummary);
      expect(team.guardrailBadges).toEqual(entry.guardrailBadges);
      expect(team.readOnly).toBe(entry.allWorkersReadOnly);
    }

    // 4 non-playbook team_crew teams
    for (const crewId of [
      "team-ship-site",
      "team-office",
      "team-growth-launch",
      "team-data-diagnosis",
    ]) {
      const crew = byId[crewId];
      expect(crew.executionMode).toBe("team_crew");
      expect(crew.collabMode).toBe("team");
      expect(crew.playbookId).toBeUndefined();
    }

    // Legacy 4 team assets stay preserved; new teams use empty avatarUrl + emoji fallback
    for (const legacyId of ["team-engineering", "team-review", "team-research", "team-office"]) {
      expect(byId[legacyId].avatarUrl).toBe(`/assets/experts/${legacyId}.webp`);
    }

    for (const team of EXPERT_TEAMS) {
      expect(team.samplePrompts).toHaveLength(3);
      expect(team.systemHint.trim().length).toBeGreaterThan(10);
      for (const memberSlug of team.memberSlugs) {
        expect(knownSlugs.has(memberSlug)).toBe(true);
      }
      const wire = buildExpertTeamWirePayload(team);
      expect(wire).toEqual({
        id: team.id,
        name: team.name,
        leadAgentId: team.memberSlugs[0],
        memberSlugs: [...team.memberSlugs],
        collabMode: team.collabMode,
        systemHint: team.systemHint,
        ...(team.playbookId ? { playbookId: team.playbookId } : {}),
        executionMode: team.executionMode,
      });
    }

    expect(EXPERT_TEAM_EXECUTION_MODE_LABELS.swarm_playbook).toBe("并行蜂群");
    for (const team of EXPERT_TEAMS) {
      expect(team.name).not.toContain("剧本");
      expect(team.nickname).not.toContain("剧本");
      expect(team.description).not.toContain("剧本");
      expect(team.guardrailSummary ?? "").not.toContain("剧本");
      for (const badge of team.guardrailBadges ?? []) {
        expect(badge).not.toContain("剧本");
      }
      expect(team.systemHint).not.toContain("剧本");
    }
  });

  test("resolveAvailableExpertTeams hides teams whose lead is gated off and keeps team-office resilient when office-assistant is paused", () => {
    // Simulate research_config.enabled === false (no research-assistant) and office-assistant paused in selfhost
    const available = new Set(
      EXPERT_CATALOG.map((e) => e.slug).filter(
        (slug) => slug !== "research-assistant" && slug !== "office-assistant",
      ),
    );
    const teams = resolveAvailableExpertTeams(available);
    const ids = teams.map((t) => t.id);

    // All 4 research-led teams are hidden
    expect(ids).not.toContain("team-research");
    expect(ids).not.toContain("team-paper-revise");
    expect(ids).not.toContain("team-controlled-exp");
    expect(ids).not.toContain("team-scientific-audit");

    // Remaining 8 teams stay visible
    expect(ids).toEqual([
      "team-engineering",
      "team-review",
      "team-ship-site",
      "team-council-review",
      "team-office",
      "team-product-discovery",
      "team-growth-launch",
      "team-data-diagnosis",
    ]);

    // team-office is led by business-research-analyst and gracefully strips paused office-assistant
    const officeTeam = teams.find((t) => t.id === "team-office");
    expect(officeTeam?.memberSlugs).toEqual([
      "business-research-analyst",
      "data-bi-analyst",
      "general-assistant",
    ]);
  });

  test("covers 4 scenario collections each promoting 3 real experts or team refs", () => {
    const knownSlugs = new Set(EXPERT_CATALOG.map((e) => e.slug));
    expect(EXPERT_SCENARIOS.map((s) => s.id)).toEqual([
      "scene-research",
      "scene-coding",
      "scene-office",
      "scene-daily",
    ]);

    for (const scene of EXPERT_SCENARIOS) {
      expect(scene.backdropUrl).toBe(`/assets/experts/${scene.id}.webp`);
      expect(scene.itemSlugs).toHaveLength(3);
      for (const ref of scene.itemSlugs) {
        if (ref.startsWith("team:")) {
          expect(resolveExpertTeam(ref)).toBeDefined();
        } else {
          expect(knownSlugs.has(ref)).toBe(true);
        }
      }
    }
  });

  test("resolveExpertAvatarUrl resolves built-ins, teams, team: prefixes, and returns empty for new/custom slugs", () => {
    expect(resolveExpertAvatarUrl("coding-assistant")).toBe("/assets/experts/coding-assistant.webp");
    expect(resolveExpertAvatarUrl("security-architect")).toBe("");
    expect(resolveExpertAvatarUrl("team-research")).toBe("/assets/experts/team-research.webp");
    expect(resolveExpertAvatarUrl("team:team-review")).toBe("/assets/experts/team-review.webp");
    expect(resolveExpertAvatarUrl("team:team-council-review")).toBe("");
    expect(resolveExpertAvatarUrl("custom-community-agent")).toBe("");
    expect(resolveExpertAvatarUrl("")).toBe("");
  });

  test("resolveExpertMeta synthesizes rich display metadata for unknown community agents", () => {
    const meta = resolveExpertMeta("job-advisor", {
      displayName: "求职顾问",
      description: "自动搜索匹配职位、智能定制简历。生成结构化投递清单。",
      category: "office-docs",
      capabilities: ["职位搜索", "简历定制"],
    });

    expect(meta.slug).toBe("job-advisor");
    expect(meta.displayName).toBe("求职顾问");
    expect(meta.nickname).toBe("社区专家");
    expect(meta.category).toBe("office-docs");
    expect(meta.tagline).toBe("自动搜索匹配职位、智能定制简历");
    expect(meta.capabilities).toEqual(["职位搜索", "简历定制"]);
    expect(meta.samplePrompts).toHaveLength(3);
    expect(meta.avatarUrl).toBe("");
  });

  test("normalizeExpertCategory maps marketplace categories into the 6 canonical buckets", () => {
    expect(EXPERT_CATEGORIES.map((c) => c.id)).toEqual([
      "research-academic",
      "coding-dev",
      "product-growth",
      "data-business",
      "office-docs",
      "daily-tools",
    ]);
    expect(normalizeExpertCategory("coding-dev")).toBe("coding-dev");
    expect(normalizeExpertCategory("software-engineering")).toBe("coding-dev");
    expect(normalizeExpertCategory("research-academic")).toBe("research-academic");
    expect(normalizeExpertCategory("product-growth")).toBe("product-growth");
    expect(normalizeExpertCategory("product")).toBe("product-growth");
    expect(normalizeExpertCategory("growth")).toBe("product-growth");
    expect(normalizeExpertCategory("marketing")).toBe("product-growth");
    expect(normalizeExpertCategory("data-analysis")).toBe("data-business");
    expect(normalizeExpertCategory("finance-business")).toBe("data-business");
    expect(normalizeExpertCategory("business-finance")).toBe("data-business");
    expect(normalizeExpertCategory("office-docs")).toBe("office-docs");
    expect(normalizeExpertCategory("unknown-cat")).toBe("daily-tools");
    expect(normalizeExpertCategory(null)).toBe("daily-tools");
  });
});
