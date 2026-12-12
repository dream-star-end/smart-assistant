export type ComposerActivePluginSummary = {
  id: string;
  name: string;
  kind: "mcp" | "connector" | "plugin";
  status: "active" | "degraded" | "error";
  toolCount?: number;
};

export function formatPluginKindLabel(kind: ComposerActivePluginSummary["kind"]): string {
  if (kind === "mcp") return "MCP";
  if (kind === "connector") return "连接器";
  return "插件";
}
