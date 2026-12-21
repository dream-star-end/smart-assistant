/**
 * oc-litrag — 容器内 quote-first RAG CLI(在已 ingest 的权威文档上检索 → quote handles)。
 *
 * 用法(baseline skill oc-litrag 文档化):
 *   oc-litrag query "<问题>" [--docs <docId,...>] [--project <id>] [--top-k 8] [--mode auto|hybrid|tree]
 *   oc-litrag tree <docId> [--rebuild]
 *
 * 无 --docs 且 OC_RESEARCH_WORKSPACE 开启时走当前课题 membership(截 50)。
 * 输出 { quotes: QuoteHandle[], missing: string[], truncated?, docCount?, modeUsed?, treeTrace? }。
 * quote.text 是 master 权威 span 子串(写作唯一可引用素材);写 claim 只能引用这些 quote 的 id。
 */
import { pathToFileURL } from "node:url";
import {
  callResearch,
  exitWithCliHelp,
  fail,
  isCliHelpArg,
  isResearchWorkspaceEnabled,
  out,
  parseFlags,
  resolveCliResearchProjectId,
} from "./ocResearchClient.js";

const TOOL = "oc-litrag";
const VALID_MODES = new Set(["auto", "hybrid", "tree"]);
const USAGE = [
  'usage: oc-litrag query "<问题>" [--docs <docId,...>] [--project <id>] [--top-k N] [--mode auto|hybrid|tree]',
  "       oc-litrag tree <docId> [--rebuild]",
].join("\n");

export interface PlannedLitragRequest {
  endpoint: "litrag/query" | "litrag/tree";
  body: Record<string, unknown>;
}

export function planLitragRequest(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; plan: PlannedLitragRequest } | { ok: false; help?: boolean; error: string } {
  const [cmd, ...rest] = argv;
  if (isCliHelpArg(cmd)) {
    return { ok: false, help: true, error: USAGE };
  }
  const { positional, flags } = parseFlags(rest);

  switch (cmd) {
    case "query": {
      const query = positional.join(" ").trim();
      if (!query) {
        return {
          ok: false,
          error: 'query "<问题>" [--docs <docId,...>] [--project <id>] [--top-k N] [--mode auto|hybrid|tree]',
        };
      }
      const docIds = (flags.docs ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const workspaceOn = isResearchWorkspaceEnabled(env);
      if (docIds.length === 0 && !workspaceOn) {
        return {
          ok: false,
          error: "--docs <docId,...> required (先用 oc-ingest parse 得到 docId)",
        };
      }
      const mode = flags.mode?.trim();
      if (mode && !VALID_MODES.has(mode)) {
        return {
          ok: false,
          error: `invalid --mode "${mode}" (expected auto | hybrid | tree)`,
        };
      }
      const body: Record<string, unknown> = { query };
      if (docIds.length > 0) body.docIds = docIds;
      if (flags["top-k"]) body.topK = Number(flags["top-k"]);
      if (mode) body.mode = mode;
      if (workspaceOn) {
        const projectId = resolveCliResearchProjectId(flags, env);
        if (projectId) body.projectId = projectId;
      }
      return { ok: true, plan: { endpoint: "litrag/query", body } };
    }
    case "tree": {
      const docId = (positional[0] ?? flags.doc ?? "").trim();
      if (!docId) {
        return { ok: false, error: "tree <docId> [--rebuild]" };
      }
      const body: Record<string, unknown> = { docId };
      if (flags.rebuild === "true" || flags.rebuild === "1") {
        body.rebuild = true;
      }
      return { ok: true, plan: { endpoint: "litrag/tree", body } };
    }
    default:
      return { ok: false, error: USAGE };
  }
}

async function main(): Promise<void> {
  const planned = planLitragRequest(process.argv.slice(2));
  if (!planned.ok) {
    if (planned.help) exitWithCliHelp(planned.error);
    fail(TOOL, planned.error);
  }
  out(await callResearch(TOOL, planned.plan.endpoint, planned.plan.body));
}

const isMainModule =
  typeof require !== "undefined" && typeof module !== "undefined"
    ? require.main === module
    : Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);

if (isMainModule) {
  main().catch((e) => fail(TOOL, e instanceof Error ? e.message : String(e)));
}
