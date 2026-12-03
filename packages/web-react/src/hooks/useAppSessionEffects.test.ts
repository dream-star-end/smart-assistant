import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../lib/types";
import type { AgentGatePhase } from "./useAgentGate";
import { resolveSidebarContainerStatus } from "./useAppSessionEffects";

function makeStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    runtimeReady: true,
    ondemand: true,
    subscription: null,
    container: null,
    ...overrides,
  };
}

describe("resolveSidebarContainerStatus (OCV5-997)", () => {
  it("demo 模式恒为 null", () => {
    expect(
      resolveSidebarContainerStatus({
        demo: true,
        gatePhase: { kind: "ready", status: makeStatus({ container: { status: "running" } as AgentStatus["container"] }) },
        liveAgentStatus: makeStatus({ container: { status: "running" } as AgentStatus["container"] }),
        chatProvisioning: false,
      }),
    ).toBeNull();
  });

  it("ondemand 且无 running 容器时不假报 running，返回 stopped 与 /computer 口径一致", () => {
    const phase: AgentGatePhase = { kind: "ready", status: makeStatus({ ondemand: true, container: null }) };
    expect(
      resolveSidebarContainerStatus({
        demo: false,
        gatePhase: phase,
        liveAgentStatus: null,
        chatProvisioning: false,
      }),
    ).toBe("stopped");
  });

  it("ondemand 且 chat.provisioning 为真时返回 provisioning", () => {
    const phase: AgentGatePhase = { kind: "ready", status: makeStatus({ ondemand: true, container: null }) };
    expect(
      resolveSidebarContainerStatus({
        demo: false,
        gatePhase: phase,
        liveAgentStatus: null,
        chatProvisioning: true,
      }),
    ).toBe("provisioning");
  });

  it("ComputerStatusView 报回 liveAgentStatus 后优先实时同步到侧边栏", () => {
    const initialPhase: AgentGatePhase = {
      kind: "ready",
      status: makeStatus({ container: { status: "running" } as AgentStatus["container"] }),
    };
    const stoppedLive = makeStatus({ container: { status: "stopped" } as AgentStatus["container"] });
    expect(
      resolveSidebarContainerStatus({
        demo: false,
        gatePhase: initialPhase,
        liveAgentStatus: stoppedLive,
        chatProvisioning: false,
      }),
    ).toBe("stopped");

    const runningLive = makeStatus({ container: { status: "running" } as AgentStatus["container"] });
    expect(
      resolveSidebarContainerStatus({
        demo: false,
        gatePhase: { kind: "dormant", status: stoppedLive },
        liveAgentStatus: runningLive,
        chatProvisioning: false,
      }),
    ).toBe("running");

    const errorLive = makeStatus({ container: { status: "error", lastError: "oom" } as AgentStatus["container"] });
    expect(
      resolveSidebarContainerStatus({
        demo: false,
        gatePhase: initialPhase,
        liveAgentStatus: errorLive,
        chatProvisioning: false,
      }),
    ).toBe("error");
  });

  it("runtimeReady=false 返回 stopped，opening/provisioning/error 按阶段映射", () => {
    expect(
      resolveSidebarContainerStatus({
        demo: false,
        gatePhase: { kind: "ready", status: makeStatus({ runtimeReady: false }) },
        liveAgentStatus: null,
        chatProvisioning: false,
      }),
    ).toBe("stopped");
    expect(
      resolveSidebarContainerStatus({
        demo: false,
        gatePhase: { kind: "provisioning" },
        liveAgentStatus: null,
        chatProvisioning: false,
      }),
    ).toBe("provisioning");
    expect(
      resolveSidebarContainerStatus({
        demo: false,
        gatePhase: { kind: "error", message: "boom" },
        liveAgentStatus: null,
        chatProvisioning: false,
      }),
    ).toBe("error");
    expect(
      resolveSidebarContainerStatus({
        demo: false,
        gatePhase: { kind: "checking" },
        liveAgentStatus: null,
        chatProvisioning: false,
      }),
    ).toBeNull();
  });
});
