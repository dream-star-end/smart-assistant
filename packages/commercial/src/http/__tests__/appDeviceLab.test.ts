import assert from "node:assert/strict"
import type { IncomingMessage, ServerResponse } from "node:http"
import { randomBytes } from "node:crypto"
import { Readable } from "node:stream"
import { test } from "node:test"
import { signAccess } from "../../auth/jwt.js"
import { appDeviceAdapters, handleAppDeviceLab } from "../appDeviceLab.js"
import type { CommercialHttpDeps, RequestContext } from "../handlers.js"

function request(token: string, body: unknown): IncomingMessage {
  return Object.assign(Readable.from([JSON.stringify(body)]), {
    headers: { authorization: "Bearer " + token },
  }) as unknown as IncomingMessage
}
function response() {
  let status = 0
  let body = ""
  const res = {
    setHeader() {},
    get statusCode() { return status },
    set statusCode(value: number) { status = value },
    end(value?: string) { body = value ?? "" },
  } as unknown as ServerResponse
  return { res, status: () => status, body: () => JSON.parse(body) as Record<string, unknown> }
}
function deps(jwtSecret: string): CommercialHttpDeps {
  return {
    jwtSecret,
    v3Supervisor: { imageHandoff: {}, pool: { query: async () => ({ rowCount: 1, rows: [{ id: "3", role: "admin" }] }) } },
  } as unknown as CommercialHttpDeps
}

test("non-Harmony capability routes report truthful native-device shape", async () => {
  const jwtSecret = randomBytes(40).toString("hex")
  const { token } = await signAccess({ sub: "3", role: "admin" }, jwtSecret)
  for (const platform of ["android", "ios"] as const) {
    const out = response()
    await handleAppDeviceLab(request(token, { op: "availability" }), out.res, {} as RequestContext, deps(jwtSecret), platform)
    assert.equal(out.status(), 200)
    const value = out.body()
    assert.equal(value.platform, platform)
    assert.equal(typeof value.available, "boolean")
    assert.equal(typeof value.video, "boolean")
    assert.equal(typeof value.interactive, "boolean")
    assert.deepEqual(value.display, { width: appDeviceAdapters[platform].display[0], height: appDeviceAdapters[platform].display[1] })
    if (!value.available) {
      assert.equal(value.video, false)
      assert.equal(value.interactive, false)
      assert.equal(typeof value.reason, "string")
      assert.equal(typeof value.setup, "string")
    }
  }
})

test("generic capability route rejects unknown platform and unauthenticated requests", async () => {
  const jwtSecret = randomBytes(40).toString("hex")
  const out = response()
  const { token } = await signAccess({ sub: "3", role: "admin" }, jwtSecret)
  await assert.rejects(handleAppDeviceLab(request(token, { op: "availability", platform: "windows" }), out.res, {} as RequestContext, deps(jwtSecret)), { code: "INVALID_DEVICE_REQUEST" })
  await assert.rejects(handleAppDeviceLab(request("", { op: "availability", platform: "android" }), out.res, {} as RequestContext, deps(jwtSecret)), { code: "UNAUTHORIZED" })
})
