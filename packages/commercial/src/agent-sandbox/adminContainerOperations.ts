/** Apply authorized lifecycle commands. The admin read service still owns
 * the channel-filtered lookup; the operations below own dispatch and audit. */
import {
  ContainerNotFoundError,
  V3SupervisorMissingError,
  V3ContainerBusyError,
  lookupContainer,
  type ContainerLookup,
} from "../admin/containers.js";
import { writeAdminAuditBestEffort } from "../admin/auditWrite.js";
import type { AdminAuditAction } from "../admin/auditActions.js";
import type { AdminAuditCtx } from "../admin/accounts.js";
import type Docker from "dockerode";
import { isV5Channel } from "../runtimeChannel.js";
import { containerNameFor, stopContainer, removeContainer } from "./supervisor.js";
import {
  type V3SupervisorDeps,
  getV3ContainerStatus,
  stopAndRemoveV3Container,
} from "./v3supervisor.js";
import { requestRuntimeRecycleDrain } from "./v3ensureRunning.js";

export { V3SupervisorMissingError, V3ContainerBusyError, type ContainerLookup };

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

// 失败行为已收口到 audit.ts writeAdminAuditBestEffort(整改批);本函数只剩
// target 拼形适配(`agent_container:<id>`)。
async function auditBestEffort(
  ctx: AdminAuditCtx,
  action: AdminAuditAction,
  id: string,
  extra?: Record<string, unknown>,
): Promise<void> {
  await writeAdminAuditBestEffort(ctx, action, `agent_container:${id}`, extra ?? null, null);
}

// ─── restart ──────────────────────────────────────────────────────

/**
 * 重启容器:
 *   - v2:docker.restart({ t: 5 })。容器不存在 → dockerode 404 透传(原信息利于排障)
 *   - v3:stopAndRemoveV3Container —— ephemeral 模型下"重启"=vanish,
 *     下次用户 ws 连接 ensureRunning 会自动重 provision(volume 保留)
 *
 * 行不存在 → ContainerNotFoundError。
 */
export async function adminRestartContainer(
  id: bigint | string,
  docker: Docker,
  ctx: AdminAuditCtx,
  v3Deps?: V3SupervisorDeps,
): Promise<void> {
  const info = await lookupContainer(id);
  if (!info) throw new ContainerNotFoundError(id);
  await applyAdminContainerOperation(
    "restart", id, info, docker, v3Deps,
    (extra) => auditBestEffort(ctx, "agent_container.restart", String(id), extra),
  );
}

// ─── stop ─────────────────────────────────────────────────────────

export async function adminStopContainer(
  id: bigint | string,
  docker: Docker,
  ctx: AdminAuditCtx,
  v3Deps?: V3SupervisorDeps,
): Promise<void> {
  const info = await lookupContainer(id);
  if (!info) throw new ContainerNotFoundError(id);
  await applyAdminContainerOperation(
    "stop", id, info, docker, v3Deps,
    (extra) => auditBestEffort(ctx, "agent_container.stop", String(id), extra),
  );
}

// ─── remove ───────────────────────────────────────────────────────

export async function adminRemoveContainer(
  id: bigint | string,
  docker: Docker,
  ctx: AdminAuditCtx,
  v3Deps?: V3SupervisorDeps,
): Promise<void> {
  const info = await lookupContainer(id);
  if (!info) throw new ContainerNotFoundError(id);
  await applyAdminContainerOperation(
    "remove", id, info, docker, v3Deps,
    (extra) => auditBestEffort(ctx, "agent_container.remove", String(id), extra),
  );
}
