import { authenticateActiveCommercialUser } from "../activeUserAuth.js";
import type { RouteHandler } from "./shared.js";
import { HttpError, readJsonBody, sendJson } from "../util.js";
import { readResult, runCommand } from "../../research/compute/service.js";
import { MAX_BODY, UUID } from "../../research/compute/validate.js";

const JOBS = "/api/science-compute/jobs";
export const scienceHttp: RouteHandler = async (req, res, _ctx, deps) => {
  const missing = () => new HttpError(404, "NOT_FOUND", "未开放计算池");
  if (deps.scienceComputeEnabled !== true && deps.isSelfhostV5 !== true) throw missing();
  if (req.headers["sec-fetch-site"] === "cross-site") throw new HttpError(403, "FORBIDDEN", "请在会话中操作");
  const user = await authenticateActiveCommercialUser(req, deps.jwtSecret, {
    pool: deps.v3Supervisor?.pool, verifyActiveAccount: deps.verifyActiveAccount,
  });
  res.setHeader("Cache-Control", "private, no-store");
  const { pathname: path, searchParams } = new URL(req.url ?? "/", "http://local");
  const post = req.method === "POST";
  if (post && req.headers["content-type"]?.split(";")[0].toLowerCase().trim() !== "application/json") {
    throw new HttpError(415, "INVALID_INPUT", "需要 JSON 请求");
  }
  const suffix = path.slice(JOBS.length);
  const id = suffix.split("/")[1];
  if (!path.startsWith(JOBS) || (suffix && (!UUID.test(id ?? "") ||
    suffix !== "/" + id + (post ? "/cancel" : "")))) throw missing();
  // An incomplete or ambiguous card URL must not fall through to the full
  // detail/list APIs (or to a mutation). They remain unchanged for the CLI.
  if (searchParams.has("view") || searchParams.has("sessionId")) {
    if (req.method !== "GET" || !id || searchParams.getAll("view").length !== 1 ||
        searchParams.get("view") !== "result" || searchParams.getAll("sessionId").length !== 1) throw missing();
    const result = await readResult(Number(user.id), id, searchParams.get("sessionId"));
    sendJson(res, result.status, result.body, { "Cache-Control": "private, no-store" });
    return;
  }
  const action = suffix ? post ? "cancel" : "status" : post ? "submit" : "list";
  const body = post ? await readJsonBody(req, suffix ? 1024 : MAX_BODY) : {};
  const result = await runCommand(Number(user.id), action, suffix ? {id} : body);
  sendJson(res, result.status, result.body);
};
