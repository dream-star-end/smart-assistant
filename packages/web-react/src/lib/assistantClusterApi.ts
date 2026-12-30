import type {
  AssistantClusterMutateResponse,
  AssistantClusterSnapshot,
  AssistantConfirmationResolveRequest,
  AssistantConfirmationResolveResponse,
  ClusterCommandRequest,
  CreateClusterEdgeRequest,
  CreateClusterNodeRequest,
  PatchClusterEdgeRequest,
  PatchClusterNodeRequest,
  SteerClusterNodeRequest,
  WakeClusterNodeRequest,
} from "@openclaude/protocol/browser";
import { fetchAuthenticatedJson } from "./api";
import type { AuthSession } from "./types";

const CLUSTER_TIMEOUT_MS = 15_000; // limit-registered: web.cluster-api-timeout-ms

function timeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(CLUSTER_TIMEOUT_MS)
    : undefined;
}

export function fetchClusterSnapshot(auth: AuthSession): Promise<AssistantClusterSnapshot> {
  return fetchAuthenticatedJson<AssistantClusterSnapshot>(auth, "/api/assistant/cluster", {
    signal: timeoutSignal(),
  });
}

export function seedStarterCluster(auth: AuthSession): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(auth, "/api/assistant/cluster/seed", {
    method: "POST",
    body: JSON.stringify({}),
    signal: timeoutSignal(),
  });
}

export function createClusterNode(
  auth: AuthSession,
  req: CreateClusterNodeRequest,
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(auth, "/api/assistant/cluster/nodes", {
    method: "POST",
    body: JSON.stringify(req),
    signal: timeoutSignal(),
  });
}

export function patchClusterNode(
  auth: AuthSession,
  nodeId: string,
  patch: PatchClusterNodeRequest,
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(
    auth,
    `/api/assistant/cluster/nodes/${encodeURIComponent(nodeId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
      signal: timeoutSignal(),
    },
  );
}

export function deleteClusterNode(
  auth: AuthSession,
  nodeId: string,
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(
    auth,
    `/api/assistant/cluster/nodes/${encodeURIComponent(nodeId)}`,
    {
      method: "DELETE",
      signal: timeoutSignal(),
    },
  );
}

export function wakeClusterNode(
  auth: AuthSession,
  nodeId: string,
  req: WakeClusterNodeRequest = {},
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(
    auth,
    `/api/assistant/cluster/nodes/${encodeURIComponent(nodeId)}/wake`,
    {
      method: "POST",
      body: JSON.stringify(req),
      signal: timeoutSignal(),
    },
  );
}

export function steerClusterNode(
  auth: AuthSession,
  nodeId: string,
  req: SteerClusterNodeRequest,
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(
    auth,
    `/api/assistant/cluster/nodes/${encodeURIComponent(nodeId)}/steer`,
    {
      method: "POST",
      body: JSON.stringify(req),
      signal: timeoutSignal(),
    },
  );
}

export function createClusterEdge(
  auth: AuthSession,
  req: CreateClusterEdgeRequest,
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(auth, "/api/assistant/cluster/edges", {
    method: "POST",
    body: JSON.stringify(req),
    signal: timeoutSignal(),
  });
}

export function patchClusterEdge(
  auth: AuthSession,
  edgeId: string,
  patch: PatchClusterEdgeRequest,
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(
    auth,
    `/api/assistant/cluster/edges/${encodeURIComponent(edgeId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
      signal: timeoutSignal(),
    },
  );
}

export function deleteClusterEdge(
  auth: AuthSession,
  edgeId: string,
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(
    auth,
    `/api/assistant/cluster/edges/${encodeURIComponent(edgeId)}`,
    {
      method: "DELETE",
      signal: timeoutSignal(),
    },
  );
}

export function relayoutCluster(auth: AuthSession): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(
    auth,
    "/api/assistant/cluster/relayout",
    {
      method: "POST",
      body: JSON.stringify({}),
      signal: timeoutSignal(),
    },
  );
}

export function testClusterEdge(
  auth: AuthSession,
  edgeId: string,
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(
    auth,
    `/api/assistant/cluster/edges/${encodeURIComponent(edgeId)}/test`,
    {
      method: "POST",
      body: JSON.stringify({}),
      signal: timeoutSignal(),
    },
  );
}

export function sendClusterCommand(
  auth: AuthSession,
  req: ClusterCommandRequest,
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(
    auth,
    "/api/assistant/cluster/command",
    {
      method: "POST",
      body: JSON.stringify(req),
      signal: timeoutSignal(),
    },
  );
}

export function resolveClusterConfirmation(
  auth: AuthSession,
  confirmationId: string,
  action: AssistantConfirmationResolveRequest["action"],
): Promise<AssistantConfirmationResolveResponse> {
  return fetchAuthenticatedJson<AssistantConfirmationResolveResponse>(
    auth,
    `/api/assistant/confirmations/${encodeURIComponent(confirmationId)}/resolve`,
    {
      method: "POST",
      body: JSON.stringify({ action }),
      signal: timeoutSignal(),
    },
  );
}
