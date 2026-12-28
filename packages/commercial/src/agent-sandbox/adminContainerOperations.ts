/** Lifecycle commands for an already-authorized admin operation. The caller
 * resolves the channel-filtered DB row and supplies its own audit sink. */
import type Docker from "dockerode";
import { isV5Channel } from "../runtimeChannel.js";
import { containerNameFor, stopContainer, removeContainer } from "./supervisor.js";
import {
  type V3SupervisorDeps,
  getV3ContainerStatus,
  stopAndRemoveV3Container,
} from "./v3supervisor.js";
import { requestRuntimeRecycleDrain } from "./v3ensureRunning.js";

/**
 * v3 行(docker_name=NULL)需要 V3SupervisorDeps 才能 stop+remove。caller 没注入
 * (生产 OC_RUNTIME_IMAGE 没配 / gateway 启动时跳过 v3 路径) → 抛此错。
 * http 层应翻 503 SUPERVISOR_NOT_READY,文案告诉 admin "确认 OC_RUNTIME_IMAGE 已配"。
 */
export class V3SupervisorMissingError extends Error {
  constructor(id: bigint | string) {
    super(`agent_container ${String(id)} is a v3 row but V3SupervisorDeps not wired (check OC_RUNTIME_IMAGE)`);
    this.name = "V3SupervisorMissingError";
  }
}

export class V3ContainerBusyError extends Error {
  constructor(id: bigint | string, reason: string) {
    super(`agent_container ${String(id)} has active or unverified work (${reason})`);
    this.name = "V3ContainerBusyError";
  }
}

export type ContainerLookup =
  | { kind: "v2"; userId: number; dockerName: string }
  | { kind: "v3"; userId: number; rowId: number; containerInternalId: string | null };

async function drainV3BeforeAdminMutation(
  id: bigint | string,
  info: Extract<ContainerLookup, { kind: "v3" }>,
  deps: V3SupervisorDeps,
): Promise<void> {
  if (!isV5Channel()) return;
  const status = await getV3ContainerStatus(deps, info.userId);
  if (!status || status.containerId !== info.rowId) return;
  if (status.state === "provisioning") {
    throw new V3ContainerBusyError(id, "container_generation_changed");
  }
  if (status.state !== "running") return;
  if (status.dockerContainerId !== (info.containerInternalId ?? "")) {
    throw new V3ContainerBusyError(id, "container_generation_changed");
  }
  const drained = deps.adminRuntimeRecycleDrain
    ? await deps.adminRuntimeRecycleDrain(status)
    : await requestRuntimeRecycleDrain(deps, status);
  if (drained !== "accepted") {
    throw new V3ContainerBusyError(id, drained === "busy" ? "active_turn" : "drain_failed");
  }
}

export async function applyAdminContainerOperation(
  action: "restart" | "stop" | "remove",
  id: bigint | string,
  info: ContainerLookup,
  docker: Docker,
  v3Deps: V3SupervisorDeps | undefined,
  audit: (extra: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  if (info.kind === "v2") {
    switch (action) {
      case "restart":
        await docker.getContainer(info.dockerName).restart({ t: 5 });
        break;
      case "stop":
        await stopContainer(docker, info.userId, 5);
        break;
      case "remove":
        await removeContainer(docker, info.userId);
        break;
    }
    await audit({ kind: "v2", docker_name: info.dockerName });
    if (action === "stop") {
      // As before, name drift is diagnostic only and is checked after audit.
      const expectedName = containerNameFor(info.userId);
      if (expectedName !== info.dockerName) {
        console.warn(`[admin/containers] docker_name mismatch id=${id}: db=${info.dockerName} expected=${expectedName}`);
      }
    }
    return;
  }

  // Ephemeral: all three commands remove the current generation. Only restart
  // requests re-provisioning when the user next calls ensureRunning.
  if (!v3Deps) throw new V3SupervisorMissingError(id);
  await drainV3BeforeAdminMutation(id, info, v3Deps);
  await stopAndRemoveV3Container(v3Deps, {
    id: info.rowId,
    container_internal_id: info.containerInternalId,
  }, 5);
  await audit({
    kind: "v3",
    container_internal_id: info.containerInternalId,
    ...(action === "restart" ? { semantic: "stop_remove_then_reprovision" } : {}),
  });
}
