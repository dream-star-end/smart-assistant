import { describe, expect, it } from "vitest";
import {
  ADVISOR_PARENT_BLOCK_REASON,
  SWARM_UNSUPPORTED_REASON,
  collaborationPutBody,
  continuePrimaryWithoutAdvisor,
  docToUiState,
  isLegacyMainOnlyCollabError,
  isLegacySwarmModeUnsupportedError,
  isStaleCollabEpoch,
  keepCollabChoiceOnSaveFailure,
  recommendedAdvisorModel,
  refreshOriginalAdvisorForSend,
  sendCollabFields,
  type CollaborationConfigDoc,
} from "./collaborationConfig";

const DOC: CollaborationConfigDoc = {
  rev: 4,
  defaultMode: "solo",
  defaultAdvisorModel: "gpt-6.2-astra",
  session: {
    mode: "advisor",
    advisorModel: "gpt-6.2-astra",
    configVersion: "v1:advisor:gpt-6.2-astra",
    source: "session",
  },
  advisorModels: [
    { id: "gpt-6.2-astra", label: "GPT-6.2-Astra", engine: "codex" },
  ],
};

describe("sendCollabFields", () => {
  it("non-main top-level experts can use advisor, team, and swarm", () => {
    expect(
      sendCollabFields({
        agentId: "coding-assistant",
        mode: "advisor",
        advisorModel: "gpt-6-astra",
        configVersion: "v1:advisor:gpt-6-astra",
      }),
    ).toEqual({
      teamMode: false,
      collabMode: "advisor",
      advisorModel: "gpt-6-astra",
      collabConfigVersion: "v1:advisor:gpt-6-astra",
    });

    expect(
      sendCollabFields({
        agentId: "research-assistant",
        mode: "team",
        advisorModel: null,
        configVersion: "v1:team:",
      }),
    ).toEqual({ teamMode: true, collabMode: "team" });

    expect(
      sendCollabFields({
        agentId: "research-assistant",
        mode: "swarm",
        advisorModel: null,
        configVersion: "v1:swarm:",
        swarmSupported: true,
      }),
    ).toEqual({ teamMode: false, swarmMode: true, collabMode: "swarm" });
  });

  it("internal roles (advisor / hidden-reviewer) always stay solo", () => {
    expect(
      sendCollabFields({
        agentId: "advisor",
        mode: "team",
        advisorModel: null,
        configVersion: "v1:team:",
      }),
    ).toEqual({ teamMode: false, collabMode: "solo" });
    expect(
      sendCollabFields({
        agentId: "hidden-reviewer",
        mode: "swarm",
        advisorModel: null,
        configVersion: "v1:swarm:",
      }),
    ).toEqual({ teamMode: false, collabMode: "solo" });
  });

  it("swarm falls back cleanly to solo without blocking when model does not support swarm", () => {
    expect(
      sendCollabFields({
        agentId: "main",
        mode: "swarm",
        advisorModel: null,
        configVersion: "v1:swarm:",
        swarmSupported: false,
      }),
    ).toEqual({
      teamMode: false,
      swarmMode: false,
      collabMode: "solo",
      swarmFallbackToSolo: true,
    });
  });

  it("advisor send uses server configVersion, never a handwritten constant", () => {
    const sent = sendCollabFields({
      agentId: "main",
      mode: "advisor",
      advisorModel: DOC.session.advisorModel,
      configVersion: DOC.session.configVersion,
    });
    expect(sent.collabMode).toBe("advisor");
    expect(sent.advisorModel).toBe("gpt-6.2-astra");
    expect(sent.collabConfigVersion).toBe("v1:advisor:gpt-6.2-astra");
    expect(sent.teamMode).toBe(false);
    expect(sent.blockedReason).toBeUndefined();
  });

  it("blocks advisor send when catalog has no proven engine", () => {
    const sent = sendCollabFields({
      agentId: "main",
      mode: "advisor",
      advisorModel: "gpt-6-astra",
      configVersion: "v1:advisor:gpt-6-astra",
      advisorUnavailableReason: "顾问引擎尚未证明无工具隔离",
    });
    expect(sent.blockedReason).toMatch(/尚未证明/);
    expect(sent.collabConfigVersion).toBeUndefined();
  });

  it("uses human default reason when parent engine is blocked and server omitted reason", () => {
    const sent = sendCollabFields({
      agentId: "main",
      mode: "advisor",
      advisorModel: "gpt-6-astra",
      configVersion: "v1:advisor:gpt-6-astra",
      parentEngine: "grok",
      advisorConsultParents: ["ccb"],
    });
    expect(sent.blockedReason).toBe(ADVISOR_PARENT_BLOCK_REASON);
    expect(sent.blockedReason).not.toMatch(/CCB|一期/);
    expect(sent.collabMode).toBe("advisor");
  });

  it("blocks advisor send when parent engine is not in GET parents", () => {
    const sent = sendCollabFields({
      agentId: "main",
      mode: "advisor",
      advisorModel: "gpt-6-astra",
      configVersion: "v1:advisor:gpt-6-astra",
      parentEngine: "codex",
      advisorConsultParents: ["ccb"],
      advisorConsultParentReason: "一期仅 CCB 主会话可咨询顾问。",
    });
    expect(sent.blockedReason).toMatch(/CCB/);
    expect(sent.collabMode).toBe("advisor");
    expect(sent.collabConfigVersion).toBeUndefined();
  });

  it("blocks advisor send when GET says allowed=false, without silent solo", () => {
    const sent = sendCollabFields({
      agentId: "main",
      mode: "advisor",
      advisorModel: "gpt-6-astra",
      configVersion: "v1:advisor:gpt-6-astra",
      advisorConsultAllowed: false,
      advisorConsultParentReason: "一期仅 CCB 主会话可咨询顾问。",
    });
    expect(sent.blockedReason).toMatch(/CCB/);
    expect(sent.collabMode).toBe("advisor");
  });

  it("uses current CCB model even when GET allowed=false from a stale live engine", () => {
    const sent = sendCollabFields({
      agentId: "main",
      mode: "advisor",
      advisorModel: "gpt-6-astra",
      configVersion: "v1:advisor:gpt-6-astra",
      parentEngine: "ccb",
      advisorConsultParents: ["ccb"],
      advisorConsultAllowed: false,
      advisorConsultParentReason: "一期仅 CCB 主会话可咨询顾问。",
    });
    expect(sent.blockedReason).toBeUndefined();
    expect(sent.collabMode).toBe("advisor");
  });

  it("allows CCB parent when GET parents list includes ccb", () => {
    const sent = sendCollabFields({
      agentId: "main",
      mode: "advisor",
      advisorModel: "gpt-6-astra",
      configVersion: "v1:advisor:gpt-6-astra",
      parentEngine: "ccb",
      advisorConsultParents: ["ccb"],
      advisorConsultAllowed: true,
    });
    expect(sent.blockedReason).toBeUndefined();
    expect(sent.collabMode).toBe("advisor");
  });

  it("team maps to teamMode true without advisor fields", () => {
    expect(
      sendCollabFields({
        agentId: "main",
        mode: "team",
        advisorModel: null,
        configVersion: "v1:team:",
      }),
    ).toEqual({ teamMode: true, collabMode: "team" });
  });

  it("allows non-main expert team lead to run real team collaboration with sanitized expertTeam payload", () => {
    const sent = sendCollabFields({
      agentId: "office-assistant",
      mode: "solo",
      advisorModel: null,
      configVersion: "",
      expertTeam: {
        id: "team-office",
        name: "商业研报办公团",
        memberSlugs: ["office-assistant", "research-assistant", "general-assistant"],
        collabMode: "team",
        systemHint: "启用「商业研报办公团」：办公专家牵头统筹交付。",
      },
      swarmSupported: false,
    });
    expect(sent.teamMode).toBe(true);
    expect(sent.collabMode).toBe("team");
    expect(sent.expertTeam).toEqual({
      id: "team-office",
      name: "商业研报办公团",
      leadAgentId: "office-assistant",
      memberSlugs: ["office-assistant", "research-assistant", "general-assistant"],
      collabMode: "team",
      systemHint: "启用「商业研报办公团」：办公专家牵头统筹交付。",
    });
  });

  it("routes swarm-preferred expert team to native swarm when supported and falls back to real team delegation otherwise, preserving playbookId and executionMode", () => {
    const team = {
      id: "team-engineering",
      name: "并行开发与验收团",
      memberSlugs: ["coding-assistant", "security-architect", "qa-automation-engineer", "main"],
      collabMode: "swarm" as const,
      playbookId: "parallel-impl-verify" as const,
      executionMode: "swarm_playbook" as const,
      systemHint: "由编程专家牵头实现与测试。",
    };

    const nativeSwarm = sendCollabFields({
      agentId: "coding-assistant",
      mode: "solo",
      advisorModel: null,
      configVersion: "",
      expertTeam: team,
      swarmSupported: true,
    });
    expect(nativeSwarm.teamMode).toBe(false);
    expect(nativeSwarm.swarmMode).toBe(true);
    expect(nativeSwarm.collabMode).toBe("swarm");
    expect(nativeSwarm.blockedReason).toBeUndefined();
    expect(nativeSwarm.expertTeam).toEqual({
      id: "team-engineering",
      name: "并行开发与验收团",
      leadAgentId: "coding-assistant",
      memberSlugs: ["coding-assistant", "security-architect", "qa-automation-engineer", "main"],
      collabMode: "swarm",
      playbookId: "parallel-impl-verify",
      executionMode: "swarm_playbook",
      systemHint: "由编程专家牵头实现与测试。",
    });

    const fallbackTeam = sendCollabFields({
      agentId: "coding-assistant",
      mode: "solo",
      advisorModel: null,
      configVersion: "",
      expertTeam: team,
      swarmSupported: false,
    });
    expect(fallbackTeam.teamMode).toBe(true);
    expect(fallbackTeam.collabMode).toBe("team");
    expect(fallbackTeam.blockedReason).toBeUndefined();
    expect(fallbackTeam.expertTeam?.id).toBe("team-engineering");
    expect(fallbackTeam.expertTeam?.playbookId).toBe("parallel-impl-verify");
    expect(fallbackTeam.expertTeam?.executionMode).toBe("swarm_playbook");

    // Council mode on non-Antigravity model also safely degrades to team without dropping fields or blocking
    const councilFallback = sendCollabFields({
      agentId: "main",
      mode: "solo",
      advisorModel: null,
      configVersion: "",
      expertTeam: {
        id: "team-council-review",
        name: "多方案对抗与圆桌评审团",
        memberSlugs: ["main", "security-architect", "product-manager"],
        collabMode: "swarm",
        playbookId: "multi-option-review",
        executionMode: "council",
        systemHint: "圆桌会诊评审。",
      },
      swarmSupported: false,
    });
    expect(councilFallback.teamMode).toBe(true);
    expect(councilFallback.collabMode).toBe("team");
    expect(councilFallback.blockedReason).toBeUndefined();
    expect(councilFallback.expertTeam?.playbookId).toBe("multi-option-review");
    expect(councilFallback.expertTeam?.executionMode).toBe("council");
  });
});

describe("collaborationPutBody", () => {
  it("session save never sends asDefault unless the checkbox is true", () => {
    expect(
      collaborationPutBody({
        sessionId: "sess-a",
        mode: "advisor",
        advisorModel: "gpt-6-astra",
        expectedRev: 4,
        asDefault: false,
      }),
    ).toEqual({
      sessionId: "sess-a",
      mode: "advisor",
      advisorModel: "gpt-6-astra",
      expectedRev: 4,
    });
  });

  it("empty session without asDefault does not become a default write", () => {
    expect(
      collaborationPutBody({
        mode: "advisor",
        advisorModel: "gpt-6-astra",
        expectedRev: 1,
      }),
    ).toEqual({
      mode: "advisor",
      advisorModel: "gpt-6-astra",
      expectedRev: 1,
    });
  });

  it("asDefault true is the only way to include asDefault", () => {
    expect(
      collaborationPutBody({
        mode: "advisor",
        advisorModel: "gpt-6-astra",
        asDefault: true,
      }).asDefault,
    ).toBe(true);
  });
});

describe("stale config loads", () => {
  it("drops GET that started before a later user click", () => {
    expect(isStaleCollabEpoch(1, 2)).toBe(true);
    expect(isStaleCollabEpoch(3, 3)).toBe(false);
  });
});

describe("docToUiState advisor whitelist filtering", () => {
  it("filters out non-whitelisted advisor models and orders the 3 flagship models canonically", () => {
    const ui = docToUiState({
      ...DOC,
      advisorModels: [
        { id: "claude-opus-5.5", label: "Claude Opus 5.5", engine: "ccb" },
        { id: "antigravity-gemini-4-carbon", label: "Gemini 4 Carbon", engine: "antigravity" },
        { id: "gpt-6-astra", label: "GPT-6-Astra", engine: "codex" },
        { id: "antigravity-gemini-4-neon", label: "Gemini 4 Neon", engine: "antigravity" },
        { id: "gpt-6.2-astra", label: "GPT-6.2-Astra", engine: "codex" },
        { id: "gpt-6.2-astra", label: "GPT-6.2-Astra dup", engine: "codex" },
      ],
    });
    expect(ui.advisorModels.map((m) => m.id)).toEqual([
      "gpt-6.2-astra",
      "antigravity-gemini-4-neon",
      "antigravity-gemini-4-carbon",
    ]);
  });
});

describe("recommendedAdvisorModel", () => {
  it("prefers gpt-6.2-astra over other whitelisted models", () => {
    expect(
      recommendedAdvisorModel({
        ...docToUiState(DOC),
        advisorModels: [
          { id: "antigravity-gemini-4-neon", label: "Gemini 4 Neon", engine: "antigravity" },
          { id: "gpt-6.2-astra", label: "GPT-6.2-Astra", engine: "codex" },
        ],
      }),
    ).toBe("gpt-6.2-astra");
  });

  it("falls back to first available model when gpt-6.2-astra is absent", () => {
    expect(
      recommendedAdvisorModel({
        ...docToUiState(DOC),
        advisorModels: [
          { id: "antigravity-gemini-4-neon", label: "Gemini 4 Neon", engine: "antigravity" },
          { id: "antigravity-gemini-4-carbon", label: "Gemini 4 Carbon", engine: "antigravity" },
        ],
      }),
    ).toBe("antigravity-gemini-4-neon");
  });

  it("returns null when catalog list is empty (do not silently invent a model)", () => {
    expect(
      recommendedAdvisorModel({
        ...docToUiState(DOC),
        advisorModels: [],
      }),
    ).toBeNull();
  });
});

describe("keepCollabChoiceOnSaveFailure", () => {
  it("keeps solo/team after a failed save so the user is never locked into advisor", () => {
    expect(keepCollabChoiceOnSaveFailure("solo")).toBe(true);
    expect(keepCollabChoiceOnSaveFailure("team")).toBe(true);
    expect(keepCollabChoiceOnSaveFailure("swarm")).toBe(true);
  });

  it("rolls advisor back: it cannot run without the saved config", () => {
    expect(keepCollabChoiceOnSaveFailure("advisor")).toBe(false);
  });
});


describe("continuePrimaryWithoutAdvisor", () => {
  it("OCV5-512 recovers only a resolved empty advisor catalog without choosing another model", () => {
    expect(continuePrimaryWithoutAdvisor(docToUiState({ ...DOC, advisorModels: [] }))).toBe(true);
    expect(continuePrimaryWithoutAdvisor(docToUiState(DOC))).toBe(false);
    expect(continuePrimaryWithoutAdvisor(docToUiState({ ...DOC, advisorModels: undefined }))).toBe(false);
    expect(continuePrimaryWithoutAdvisor(docToUiState({ ...DOC, advisorModels: [], advisorUnavailableReason: "catalog unavailable: temporary" }))).toBe(false);
    expect(continuePrimaryWithoutAdvisor(docToUiState({ ...DOC, advisorModels: [], session: { ...DOC.session, mode: "solo" } }))).toBe(false);
    expect(DOC.session.advisorModel).toBe("gpt-6.2-astra");
  });
});

describe("refreshOriginalAdvisorForSend", () => {
  it("freezes the original advisor across another endpoint's team or advisor change", () => {
    const original = docToUiState({ ...DOC, advisorModels: [] });
    for (const session of [
      { ...DOC.session, mode: "team" as const, advisorModel: null },
      { ...DOC.session, advisorModel: "other-advisor" },
    ]) {
      const refreshed = refreshOriginalAdvisorForSend(original, {
        ...DOC, session, advisorModels: [{ id: "other-advisor", label: "Other", engine: "codex" }],
      });
      expect(refreshed.continueSolo).toBe(true);
      expect(refreshed.state.mode).toBe("advisor");
      expect(refreshed.state.advisorModel).toBe(original.advisorModel);
      expect(refreshed.state.configVersion).toBe("");
    }
    const restored = refreshOriginalAdvisorForSend(original, DOC);
    expect(restored.continueSolo).toBe(false);
    expect(restored.state.advisorModel).toBe("gpt-6.2-astra");
    expect(restored.state.configVersion).toBe(DOC.session.configVersion);
    expect(original.advisorModels).toEqual([]);
  });
});

describe("legacy container rolling-upgrade skew classifiers", () => {
  it("matches exact 400 pre-OCV5-1053 mode and main-only validation errors without swallowing other errors", () => {
    expect(
      isLegacySwarmModeUnsupportedError({
        status: 400,
        body: { error: "mode must be solo|advisor|team" },
        message: "mode must be solo|advisor|team（追踪号 669b9cb3000da0f481f3180d4a1e03ba）",
      }),
    ).toBe(true);
    expect(
      isLegacySwarmModeUnsupportedError({
        status: 400,
        message: "mode must be solo|advisor|team（追踪号 abc123）",
      }),
    ).toBe(true);
    expect(
      isLegacySwarmModeUnsupportedError({
        status: 400,
        body: { error: "advisorModel required" },
        message: "advisorModel required",
      }),
    ).toBe(false);
    expect(
      isLegacySwarmModeUnsupportedError({
        status: 500,
        body: { error: "mode must be solo|advisor|team" },
      }),
    ).toBe(false);

    expect(
      isLegacyMainOnlyCollabError({
        status: 400,
        body: { error: "collaboration config is main-only" },
        message: "collaboration config is main-only（追踪号 req-1）",
      }),
    ).toBe(true);
    expect(
      isLegacyMainOnlyCollabError({
        status: 400,
        body: { error: "collaboration config is not available for internal system agents" },
      }),
    ).toBe(false);
  });
});

describe("SWARM_UNSUPPORTED_REASON user-facing copy", () => {
  it("guides users to models with the swarm icon without leaking internal Antigravity engine codename", () => {
    expect(SWARM_UNSUPPORTED_REASON).not.toMatch(/Antigravity/i);
    expect(SWARM_UNSUPPORTED_REASON).toContain("蜂群图标");
  });
});
