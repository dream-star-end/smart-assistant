import { describe, expect, test } from "vitest";
import {
  EXPERT_CATALOG,
  EXPERT_CATEGORIES,
  EXPERT_SCENARIOS,
  EXPERT_TEAMS,
  buildExpertTeamWirePayload,
  normalizeExpertCategory,
  resolveAvailableExpertTeams,
  resolveExpertAvatarUrl,
  resolveExpertMeta,
  resolveExpertTeam,
} from "./expertCatalog";

describe("expertCatalog", () => {
  test("only includes the 5 real backend-seeded experts and zero unseeded ghost presets", () => {
    const expected: Array<[string, string, string]> = [
      ["main", "全能助手", "全能搭档"],
      ["coding-assistant", "编程专家", "代码匠"],
      ["research-assistant", "科研专家", "学术通"],
      ["office-assistant", "办公专家", "效率官"],
      ["general-assistant", "通用专家", "灵感手"],
    ];

    const slugs = EXPERT_CATALOG.map((e) => e.slug);
    expect(slugs).toEqual(expected.map(([slug]) => slug));

    // Retired ghost presets without backend seeds must never exist in EXPERT_CATALOG
    expect(slugs).not.toContain("auditor");
    expect(slugs).not.toContain("explorer");
    expect(slugs).not.toContain("personal-butler");

    for (const [slug, displayName, nickname] of expected) {
      const meta = resolveExpertMeta(slug);
      expect(meta.displayName).toBe(displayName);
      expect(meta.nickname).toBe(nickname);
      expect(meta.avatarUrl).toBe(`/assets/experts/${slug}.webp`);
      expect(meta.capabilities.length).toBeGreaterThanOrEqual(2);
      expect(meta.samplePrompts).toHaveLength(3);
      expect(meta.fallbackGradient).toContain("linear-gradient(");
    }
  });

  test("covers 4 expert teams referencing only real seeded members and valid collab modes", () => {
    const knownSlugs = new Set(EXPERT_CATALOG.map((e) => e.slug));
    expect(EXPERT_TEAMS.map((t) => t.id)).toEqual([
      "team-research",
      "team-engineering",
      "team-office",
      "team-review",
    ]);

    const byId = Object.fromEntries(EXPERT_TEAMS.map((t) => [t.id, t]));
    expect(byId["team-research"].collabMode).toBe("swarm");
    expect(byId["team-research"].memberSlugs).toEqual([
      "research-assistant",
      "general-assistant",
      "office-assistant",
    ]);
    expect(byId["team-engineering"].collabMode).toBe("swarm");
    expect(byId["team-engineering"].memberSlugs).toEqual([
      "coding-assistant",
      "general-assistant",
      "main",
    ]);
    expect(byId["team-office"].collabMode).toBe("team");
    expect(byId["team-office"].memberSlugs).toEqual([
      "office-assistant",
      "research-assistant",
      "general-assistant",
    ]);
    expect(byId["team-review"].collabMode).toBe("team");
    expect(byId["team-review"].memberSlugs).toEqual([
      "coding-assistant",
      "general-assistant",
    ]);

    for (const team of EXPERT_TEAMS) {
      expect(team.avatarUrl).toBe(`/assets/experts/${team.id}.webp`);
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
      });
    }
  });

  test("resolveAvailableExpertTeams hides teams whose lead is gated off and trims unavailable members", () => {
    // Simulate research_config.enabled === false (no research-assistant)
    const available = new Set([
      "main",
      "coding-assistant",
      "office-assistant",
      "general-assistant",
    ]);
    const teams = resolveAvailableExpertTeams(available);
    expect(teams.map((t) => t.id)).toEqual([
      "team-engineering",
      "team-office",
      "team-review",
    ]);
    const officeTeam = teams.find((t) => t.id === "team-office");
    expect(officeTeam?.memberSlugs).toEqual(["office-assistant", "general-assistant"]);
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

  test("resolveExpertAvatarUrl resolves built-ins, teams, team: prefixes, and returns empty for custom slugs", () => {
    expect(resolveExpertAvatarUrl("coding-assistant")).toBe("/assets/experts/coding-assistant.webp");
    expect(resolveExpertAvatarUrl("team-research")).toBe("/assets/experts/team-research.webp");
    expect(resolveExpertAvatarUrl("team:team-review")).toBe("/assets/experts/team-review.webp");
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

  test("normalizeExpertCategory maps known marketplace categories into the 4 canonical buckets", () => {
    expect(EXPERT_CATEGORIES.map((c) => c.id)).toEqual([
      "research-academic",
      "coding-dev",
      "office-docs",
      "daily-tools",
    ]);
    expect(normalizeExpertCategory("coding-dev")).toBe("coding-dev");
    expect(normalizeExpertCategory("software-engineering")).toBe("coding-dev");
    expect(normalizeExpertCategory("research-academic")).toBe("research-academic");
    expect(normalizeExpertCategory("office-docs")).toBe("office-docs");
    expect(normalizeExpertCategory("business-finance")).toBe("office-docs");
    expect(normalizeExpertCategory("unknown-cat")).toBe("daily-tools");
    expect(normalizeExpertCategory(null)).toBe("daily-tools");
  });
});
