import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { signAccess } from "../../auth/jwt.js";
import { scienceHttp } from "../routes/scienceCompute.js";
import type { CommercialHttpDeps, RequestContext } from "../routes/shared.js";

test("result projection cannot downgrade to list, full details or a write on ambiguous input", async () => {
  const jwtSecret = randomBytes(32);
  const { token } = await signAccess({ sub: "3", role: "user" }, jwtSecret);
  const deps: CommercialHttpDeps = {
    jwtSecret, isSelfhostV5: true, verifyActiveAccount: async () => true,
    mailer: {} as CommercialHttpDeps["mailer"],
    redis: {} as CommercialHttpDeps["redis"],
  };
  const collection = "/api/science-compute/jobs";
  const detail = collection + "/" + randomUUID();
  const view = "?view=result&sessionId=origin";
  const headers = new Map<string, string>();
  const res = {
    setHeader: (name: string, value: string) => headers.set(name, value),
    end: () => {},
  } as unknown as ServerResponse;
  const call = (url: string, method = "GET", options = deps) => scienceHttp({
    method, url, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  } as IncomingMessage, res, {} as RequestContext, options);
  await assert.rejects(call(detail + view, "GET", { ...deps, isSelfhostV5: false, scienceComputeEnabled: false }), { status: 404 });
  await assert.rejects(call(detail + view, "GET", { ...deps, isSelfhostV5: false, scienceComputeEnabled: true, verifyActiveAccount: async () => false }), { status: 403 });
  await assert.rejects(call(detail + view, "GET", { ...deps, verifyActiveAccount: async () => false }), { status: 403 });
  for (const url of [collection + view, detail + "?view=result", detail + "?sessionId=origin",
    detail + view + "&view=full", detail + view + "&sessionId=other"]) {
    await assert.rejects(call(url), { status: 404 });
  }
  await assert.rejects(call(collection + view, "POST"), { status: 404 });
  await assert.rejects(call(detail + "/cancel" + view, "POST"), { status: 404 });
  await call(detail + "?view=result&sessionId=..");
  assert.equal(res.statusCode, 404);
  assert.equal(headers.get("Cache-Control"), "private, no-store");
});
