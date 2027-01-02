import type {
  AssistantClusterMutateResponse,
  AssistantClusterSnapshot,
  AssistantConfirmationResolveRequest,
  AssistantConfirmationResolveResponse,
  ClusterCommandRequest,
  ClusterOutcomeRequest,
  ClusterNodeRunDetailResponse,
  ClusterNodeRunsListResponse,
  ClusterNodeWebhookResponse,
  ConfigureClusterNodeWebhookRequest,
  CreateClusterEdgeRequest,
  CreateClusterNodeRequest,
  PatchClusterEdgeRequest,
  PatchClusterNodeRequest,
  SteerClusterNodeRequest,
  TestClusterNodeWebhookRequest,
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
    `/api/assistant/cluster/nodes/${encodeURIComponent(nodeId)}?purgeArchived=1`,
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

export function configureClusterNodeWebhook(
  auth: AuthSession,
  nodeId: string,
  req: ConfigureClusterNodeWebhookRequest,
): Promise<ClusterNodeWebhookResponse> {
  return fetchAuthenticatedJson<ClusterNodeWebhookResponse>(
    auth,
    `/api/assistant/cluster/nodes/${encodeURIComponent(nodeId)}/webhook`,
    {
      method: "POST",
      body: JSON.stringify(req),
      signal: timeoutSignal(),
    },
  );
}

export function deleteClusterNodeWebhook(
  auth: AuthSession,
  nodeId: string,
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(
    auth,
    `/api/assistant/cluster/nodes/${encodeURIComponent(nodeId)}/webhook`,
    {
      method: "DELETE",
      signal: timeoutSignal(),
    },
  );
}

export function testClusterNodeWebhook(
  auth: AuthSession,
  nodeId: string,
  req: TestClusterNodeWebhookRequest = {},
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(
    auth,
    `/api/assistant/cluster/nodes/${encodeURIComponent(nodeId)}/webhook/test`,
    {
      method: "POST",
      body: JSON.stringify(req),
      signal: timeoutSignal(),
    },
  );
}

export function fetchClusterNodeRuns(
  auth: AuthSession,
  nodeId: string,
  limit = 10,
): Promise<ClusterNodeRunsListResponse> {
  return fetchAuthenticatedJson<ClusterNodeRunsListResponse>(
    auth,
    `/api/assistant/cluster/nodes/${encodeURIComponent(nodeId)}/runs?limit=${encodeURIComponent(String(limit))}`,
    {
      signal: timeoutSignal(),
    },
  );
}

export function fetchClusterNodeRunDetail(
  auth: AuthSession,
  nodeId: string,
  runId: string,
): Promise<ClusterNodeRunDetailResponse> {
  return fetchAuthenticatedJson<ClusterNodeRunDetailResponse>(
    auth,
    `/api/assistant/cluster/nodes/${encodeURIComponent(nodeId)}/runs/${encodeURIComponent(runId)}`,
    {
      signal: timeoutSignal(),
    },
  );
}

export function updateClusterOutcome(
  auth: AuthSession,
  outcome: ClusterOutcomeRequest,
): Promise<AssistantClusterMutateResponse> {
  return fetchAuthenticatedJson<AssistantClusterMutateResponse>(auth, "/api/assistant/cluster/command", {
    method: "POST",
    body: JSON.stringify({ outcome }),
    signal: timeoutSignal(),
  });
}
