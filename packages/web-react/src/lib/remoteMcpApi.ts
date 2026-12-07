import { bearerHeaders, callWithRefresh, fetchWithExecutionGuard, jsonOrThrow } from "./api/http";
import type { AuthSession } from "./types";

export type RemoteMcpTransport = "streamable-http" | "sse";
export type RemoteMcpAuthType = "none" | "bearer" | "headers";

export interface RemoteMcpToolSummary {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export interface RemoteMcpServerView {
  id: string;
  name: string;
  slug: string;
  url: string;
  transport: RemoteMcpTransport;
  authType: RemoteMcpAuthType;
  hasCredentials: boolean;
  headerKeys: string[];
  queryParamKeys?: string[];
  enabled: boolean;
  tools: RemoteMcpToolSummary[];
  toolCount: number;
  lastProbedAt: string | null;
  lastProbeError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RemoteMcpProbeResult {
  ok: true;
  protocolVersion: string;
  serverInfo?: { name?: string; version?: string };
  tools: RemoteMcpToolSummary[];
  latencyMs: number;
}

export interface CreateRemoteMcpInput {
  name: string;
  slug?: string;
  url: string;
  transport: RemoteMcpTransport;
  authType: RemoteMcpAuthType;
  bearerToken?: string;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  enabled?: boolean;
  autoProbe?: boolean;
}

export interface UpdateRemoteMcpInput {
  name?: string;
  url?: string;
  transport?: RemoteMcpTransport;
  authType?: RemoteMcpAuthType;
  bearerToken?: string;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  clearCredentials?: boolean;
  enabled?: boolean;
}

export interface ProbeRemoteMcpPreviewInput {
  serverId?: string;
  url: string;
  transport: RemoteMcpTransport;
  authType: RemoteMcpAuthType;
  bearerToken?: string;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
}

export interface OpenApiActionPreview {
  id: string;
  method: string;
  path: string;
  description: string;
  effect: "read" | "write";
  riskLevel: "low" | "medium" | "high";
  paramCount: number;
  hasBody: boolean;
}

export interface OpenApiPreviewResponse {
  blueprint: Record<string, unknown>;
  compiledPublishBody?: Record<string, unknown>;
  summary: {
    title: string;
    description: string;
    specVersion: string;
    apiOrigin: string;
    basePath: string;
    detectedAuth: "bearer" | "api-key" | "oauth2-auth-code" | "none";
    blueprintAuthMode: "static-token" | "oauth2-auth-code";
    totalOperationsFound: number;
    importedActions: number;
    skippedOperations: number;
    readActions: number;
    writeActions: number;
    highRiskActions: number;
    validForPublish: boolean;
  };
  warnings: string[];
  validationErrors: string[];
  actionsPreview: OpenApiActionPreview[];
}

export interface OpenApiPreviewRequest {
  specText?: string;
  url?: string;
  overrides?: {
    slug?: string;
    name?: string;
    baseUrl?: string;
    maxActions?: number;
  };
}

export const remoteMcpApi = {
  listServers: (a: AuthSession): Promise<{ servers: RemoteMcpServerView[] }> =>
    jsonOrThrow<{ servers: RemoteMcpServerView[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/mcp/servers", {
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  createServer: (
    a: AuthSession,
    body: CreateRemoteMcpInput,
  ): Promise<{ server: RemoteMcpServerView; probe?: RemoteMcpProbeResult }> =>
    jsonOrThrow<{ server: RemoteMcpServerView; probe?: RemoteMcpProbeResult }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/mcp/servers", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    ),

  updateServer: (
    a: AuthSession,
    id: string,
    body: UpdateRemoteMcpInput,
  ): Promise<{ server: RemoteMcpServerView }> =>
    jsonOrThrow<{ server: RemoteMcpServerView }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/mcp/servers/${encodeURIComponent(id)}`, {
          method: "PATCH",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    ),

  deleteServer: (a: AuthSession, id: string): Promise<{ ok: true }> =>
    jsonOrThrow<{ ok: true }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/mcp/servers/${encodeURIComponent(id)}`, {
          method: "DELETE",
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  probeServer: (
    a: AuthSession,
    id: string,
  ): Promise<{ server: RemoteMcpServerView; probe: RemoteMcpProbeResult }> =>
    jsonOrThrow<{ server: RemoteMcpServerView; probe: RemoteMcpProbeResult }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/mcp/servers/${encodeURIComponent(id)}/probe`, {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t),
        }),
      ),
    ),

  probePreview: (
    a: AuthSession,
    body: ProbeRemoteMcpPreviewInput,
  ): Promise<RemoteMcpProbeResult> =>
    jsonOrThrow<RemoteMcpProbeResult>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/mcp/servers/probe-preview", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    ),

  previewOpenApi: (
    a: AuthSession,
    body: OpenApiPreviewRequest,
  ): Promise<OpenApiPreviewResponse> =>
    jsonOrThrow<OpenApiPreviewResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard("/api/connectors/openapi/preview", {
          method: "POST",
          credentials: "include",
          headers: bearerHeaders(t, true),
          body: JSON.stringify(body),
        }),
      ),
    ),
};
