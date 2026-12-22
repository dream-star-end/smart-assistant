import { authenticateActiveCommercialUser } from "../activeUserAuth.js";
import type { RouteHandler } from "./shared.js";
import { HttpError, readJsonBody, sendJson } from "../util.js";
import { runCommand } from "../../research/compute/service.js";
import { MAX_BODY, UUID } from "../../research/compute/validate.js";

export const JOBS = "/api/science-compute/jobs";
export const scienceHttp: RouteHandler = async (req, res, _ctx, deps) => {
  const missing = () => new HttpError(404, "NOT_FOUND", "未开放计算池");
  if (deps.isSelfhostV5 !== true) throw missing();
  if (req.headers["sec-fetch-site"] === "cross-site") throw new HttpError(403, "FORBIDDEN", "请在会话中操作");
  const user = await authenticateActiveCommercialUser(req, deps.jwtSecret, {
    pool: deps.v3Supervisor?.pool, verifyActiveAccount: deps.verifyActiveAccount,
  });
  res.setHeader("Cache-Control", "private, no-store");
  const path = new URL(req.url ?? "/", "http://local").pathname;
  const post = req.method === "POST";
  if (post && req.headers["content-type"]?.split(";")[0].toLowerCase().trim() !== "application/json") {
    throw new HttpError(415, "INVALID_INPUT", "需要 JSON 请求");
  }
  const suffix = path.slice(JOBS.length);
  const id = suffix.split("/")[1];
  if (!path.startsWith(JOBS) || (suffix && (!UUID.test(id ?? "") ||
    suffix !== "/" + id + (post ? "/cancel" : "")))) throw missing();
  const action = suffix ? post ? "cancel" : "status" : post ? "submit" : "list";
  const body = post ? await readJsonBody(req, suffix ? 1024 : MAX_BODY) : {};
  const result = await runCommand(Number(user.id), action, suffix ? {id} : body);
  sendJson(res, result.status, result.body);
};
